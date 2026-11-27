const minisrv_service_file = true;
request_is_async = true;

/*
 * wtv-nxt:/xiph - browse the Xiph.org Icecast directory (dir.xiph.org/yp.xml)
 *
 * Query args:
 *   genre=<word>   only stations whose genre contains this word
 *   q=<text>       search station name, genre and current song
 *   codec=<mime>   only this server_type (must also be whitelisted)
 *   sort=bitrate   sort by bitrate (default: name)
 *   page=<n>       1-based page number
 *   list=1         show the station list (otherwise the index page)
 *   refresh=1      drop the cached directory and refetch
 *
 * Config (minisrv_config.services['wtv-nxt']):
 *   xiph_yp_url, xiph_cache_minutes, xiph_page_size, xiph_codec_whitelist
 *
 * The parsed directory is kept in memory (on wtvshared, which lives for the
 * whole server process) and on disk in SessionStore so restarts do not refetch
 * the ~9 MB yp.xml.
 */

const svc_config = minisrv_config.services[service_name] || {};
const yp_url = svc_config.xiph_yp_url || "https://dir.xiph.org/yp.xml";
const cache_ms = (parseInt(svc_config.xiph_cache_minutes) || 30) * 60 * 1000;
const page_size = parseInt(svc_config.xiph_page_size) || 25;
const codec_whitelist = (svc_config.xiph_codec_whitelist || ["audio/mpeg", "audio/aac", "audio/aacp"]).map((c) => String(c).trim().toLowerCase());
const cache_file = path.join(wtvshared.getAbsolutePath(minisrv_config.config.SessionStore), "xiph_yp_cache.json");
const max_name_len = 60;
const max_song_len = 70;
const top_genre_count = 40;

const query = request_headers.query || {};

function qstr(k) {
	let v = query[k];
	if (Array.isArray(v)) v = v[0];
	return (v === undefined || v === null) ? "" : String(v).trim();
}

/* ---------- text helpers ---------- */

function decodeXmlEntities(s) {
	return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, e) => {
		switch (e) {
			case "amp": return "&";
			case "lt": return "<";
			case "gt": return ">";
			case "quot": return "\"";
			case "apos": return "'";
		}
		const code = (e[1] === "x") ? parseInt(e.substring(2), 16) : parseInt(e.substring(1), 10);
		try { return String.fromCodePoint(code); } catch (err) { return ""; }
	});
}

// WebTV only knows Latin-1: entity-encode 0x80-0xFF, drop everything above
function htmlSafe(s) {
	let out = "";
	for (const ch of String(s)) {
		const c = ch.codePointAt(0);
		if (ch === "&") out += "&amp;";
		else if (ch === "<") out += "&lt;";
		else if (ch === ">") out += "&gt;";
		else if (ch === "\"") out += "&quot;";
		else if (c < 0x20) out += " ";
		else if (c < 0x80) out += ch;
		else if (c >= 0xA0 && c <= 0xFF) out += "&#" + c + ";";
		else out += "?";
	}
	return out.replace(/\?{2,}/g, "?").replace(/\s{2,}/g, " ").trim();
}

function truncate(s, len) {
	s = String(s || "");
	return (s.length > len) ? s.substring(0, len - 3) + "..." : s;
}

function baseCodec(server_type) {
	return String(server_type || "").split(";")[0].replace(/["']/g, "").trim().toLowerCase();
}

function streamLink(listen_url) {
	return listen_url + ((listen_url.indexOf("?") === -1) ? "?" : "&") + "wtv-bypass-proxy=true";
}

function selfLink(overrides) {
	const params = new URLSearchParams();
	const keep = { list: qstr("list"), genre: qstr("genre"), q: qstr("q"), codec: qstr("codec"), sort: qstr("sort"), page: qstr("page") };
	Object.assign(keep, overrides);
	Object.keys(keep).forEach((k) => {
		if (keep[k] !== "" && keep[k] !== null && keep[k] !== undefined) params.append(k, keep[k]);
	});
	const qs = params.toString();
	return service_name + ":/xiph" + (qs ? "?" + qs : "");
}

/* ---------- directory fetch / parse / cache ---------- */

function parseYP(xml) {
	const entries = [];
	const seen = new Set();
	const entry_re = /<entry>([\s\S]*?)<\/entry>/g;
	const field = (body, name) => {
		const m = body.match(new RegExp("<" + name + ">([\\s\\S]*?)</" + name + ">"));
		return m ? decodeXmlEntities(m[1]).trim() : "";
	};
	let m;
	while ((m = entry_re.exec(xml)) !== null) {
		const body = m[1];
		const listen_url = field(body, "listen_url");
		if (!/^https?:\/\//i.test(listen_url)) continue;
		if (seen.has(listen_url)) continue;
		seen.add(listen_url);
		entries.push({
			n: field(body, "server_name") || listen_url,
			t: baseCodec(field(body, "server_type")),
			b: parseInt(field(body, "bitrate")) || 0,
			u: listen_url,
			s: field(body, "current_song"),
			g: field(body, "genre")
		});
	}
	return entries;
}

function fetchYP() {
	return new Promise((resolve, reject) => {
		const urlObj = new URL(yp_url);
		const lib = (urlObj.protocol === "https:") ? https : http;
		const req = lib.get(yp_url, {
			headers: {
				"User-Agent": "minisrv/" + minisrv_version_string,
				"Accept-Encoding": "gzip"
			},
			timeout: 60000
		}, (res) => {
			if (res.statusCode !== 200) {
				res.resume();
				reject(new Error("HTTP " + res.statusCode + " from " + yp_url));
				return;
			}
			let stream = res;
			if ((res.headers["content-encoding"] || "").toLowerCase() === "gzip") stream = res.pipe(zlib.createGunzip());
			const chunks = [];
			stream.on("data", (c) => chunks.push(c));
			stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			stream.on("error", reject);
		});
		req.on("timeout", () => {
			if (typeof req.destroy === "function") req.destroy();
			else req.abort();
			reject(new Error("Timed out fetching " + yp_url));
		});
		req.on("error", reject);
	});
}

function readDiskCache() {
	try {
		if (!fs.existsSync(cache_file)) return null;
		const obj = JSON.parse(fs.readFileSync(cache_file, "utf8"));
		if (obj && Array.isArray(obj.entries) && obj.fetched) return obj;
	} catch (e) {
		console.error(" * xiph: could not read disk cache", e.message);
	}
	return null;
}

function writeDiskCache(obj) {
	try {
		fs.writeFileSync(cache_file, JSON.stringify(obj));
	} catch (e) {
		console.error(" * xiph: could not write disk cache", e.message);
	}
}

function getDirectory(force_refresh) {
	// wtvshared persists for the life of the server, VM script globals do not
	if (!wtvshared._xiph) {
		Object.defineProperty(wtvshared, "_xiph", { value: { cache: null, pending: null }, enumerable: false });
	}
	const state = wtvshared._xiph;
	const now = Date.now();

	if (!state.cache && !force_refresh) state.cache = readDiskCache();
	if (state.cache && !force_refresh && (now - state.cache.fetched) < cache_ms) return Promise.resolve(state.cache);
	if (state.pending) return state.pending;

	console.log(" * xiph: fetching", yp_url);
	state.pending = fetchYP()
		.then((xml) => {
			const obj = { fetched: Date.now(), entries: parseYP(xml) };
			console.log(" * xiph: parsed", obj.entries.length, "unique streams");
			state.cache = obj;
			writeDiskCache(obj);
			return obj;
		})
		.catch((err) => {
			// serve stale data rather than nothing
			if (state.cache) {
				console.error(" * xiph: refresh failed, using stale cache:", err.message);
				return state.cache;
			}
			throw err;
		})
		.finally(() => { state.pending = null; });
	return state.pending;
}

/* ---------- page building ---------- */

function pageHeader(title) {
	return `<html>
<head>
<title>${htmlSafe(title)}</title>
<display nosave>
</head>
<body bgcolor="#191919" text="#44cc55" link="#36d5ff" vlink="#36d5ff" hspace=0 vspace=0>
<table width=100% cellspacing=0 cellpadding=6>
<tr><td bgcolor="#2a2a2a">
<font size=+1><b><a href="${service_name}:/xiph">Xiph Radio Directory</a></b></font>
</td></tr>
</table>
<table width=100% cellspacing=0 cellpadding=8><tr><td>
`;
}

function pageFooter(dir) {
	const age = Math.round((Date.now() - dir.fetched) / 60000);
	return `
<p><font size=-1 color="#888888">Directory from dir.xiph.org, updated ${age} min ago.</font>
</td></tr></table>
</body>
</html>`;
}

function searchForm() {
	return `<form action="${service_name}:/xiph" method="GET">
<input type="hidden" name="list" value="1">
Search: <input type="text" name="q" value="${htmlSafe(qstr("q"))}" size=24 bgcolor="#000000" text="#44cc55" cursor="#44cc55">
<input type="submit" value="Find">
</form>
`;
}

function whitelisted(dir) {
	return dir.entries.filter((e) => codec_whitelist.includes(e.t));
}

function buildIndex(dir) {
	const list = whitelisted(dir);

	// codec counts
	const codecs = {};
	list.forEach((e) => { codecs[e.t] = (codecs[e.t] || 0) + 1; });

	// genre word counts
	const genres = {};
	list.forEach((e) => {
		const words = new Set(e.g.toLowerCase().split(/[\s,\/;|]+/).filter((w) => w.length > 1 && /^[a-z0-9&'-]+$/.test(w)));
		words.forEach((w) => { genres[w] = (genres[w] || 0) + 1; });
	});
	const top = Object.keys(genres).sort((a, b) => genres[b] - genres[a]).slice(0, top_genre_count).sort();

	let out = pageHeader("Xiph Radio Directory");
	out += searchForm();
	out += `<p><a href="${selfLink({ list: "1", page: "", q: "", genre: "", codec: "" })}"><b>All stations</b></a> (${list.length})\n`;

	out += `<p><b>By format</b><br>\n`;
	Object.keys(codecs).sort().forEach((c) => {
		out += `<a href="${selfLink({ list: "1", codec: c, page: "", q: "", genre: "" })}">${htmlSafe(c)}</a> (${codecs[c]})&nbsp; \n`;
	});

	out += `<p><b>By genre</b>\n<table cellspacing=0 cellpadding=2 width=100%>\n`;
	const cols = 4;
	for (let i = 0; i < top.length; i += cols) {
		out += "<tr>";
		for (let j = i; j < i + cols; j++) {
			if (j < top.length) {
				const g = top[j];
				out += `<td width=25%><a href="${selfLink({ list: "1", genre: g, page: "", q: "", codec: "" })}">${htmlSafe(g)}</a></td>`;
			} else {
				out += "<td width=25%>&nbsp;</td>";
			}
		}
		out += "</tr>\n";
	}
	out += "</table>\n";
	out += pageFooter(dir);
	return out;
}

function buildList(dir) {
	let list = whitelisted(dir);
	const genre = qstr("genre").toLowerCase();
	const q = qstr("q").toLowerCase();
	const codec = qstr("codec").toLowerCase();
	const sort = qstr("sort");

	if (codec) list = list.filter((e) => e.t === codec);
	if (genre) list = list.filter((e) => e.g.toLowerCase().split(/[\s,\/;|]+/).includes(genre));
	if (q) list = list.filter((e) => (e.n + " " + e.g + " " + e.s).toLowerCase().indexOf(q) !== -1);

	if (sort === "bitrate") list.sort((a, b) => (b.b - a.b) || a.n.localeCompare(b.n));
	else list.sort((a, b) => a.n.toLowerCase().localeCompare(b.n.toLowerCase()));

	const pages = Math.max(1, Math.ceil(list.length / page_size));
	let page = parseInt(qstr("page")) || 1;
	if (page < 1) page = 1;
	if (page > pages) page = pages;
	const slice = list.slice((page - 1) * page_size, page * page_size);

	let title = "All stations";
	if (genre) title = "Genre: " + genre;
	if (codec) title = "Format: " + codec;
	if (q) title = "Search: " + qstr("q");

	let out = pageHeader("Xiph - " + title);
	out += searchForm();
	out += `<p><b>${htmlSafe(title)}</b> - ${list.length} station${list.length === 1 ? "" : "s"}`;
	out += ` &nbsp; <font size=-1>Sort: `;
	out += (sort === "bitrate") ? `<a href="${selfLink({ sort: "", page: "" })}">name</a> | <b>bitrate</b>` : `<b>name</b> | <a href="${selfLink({ sort: "bitrate", page: "" })}">bitrate</a>`;
	out += `</font>\n`;

	if (slice.length === 0) {
		out += "<p>No stations found.\n";
	} else {
		out += `<table width=100% cellspacing=0 cellpadding=3>\n`;
		slice.forEach((e, i) => {
			const bg = (i % 2) ? "#202020" : "#191919";
			const info = [e.t, e.b ? e.b + "k" : ""].filter((x) => x).join(" ");
			out += `<tr><td bgcolor="${bg}"><a href="${htmlSafe(streamLink(e.u))}">${htmlSafe(truncate(e.n, max_name_len))}</a>`;
			out += ` <font size=-1 color="#888888">${htmlSafe(info)}</font>`;
			if (e.g) out += `<br><font size=-1 color="#aaaaaa">${htmlSafe(truncate(e.g, max_song_len))}</font>`;
			if (e.s) out += `<br><font size=-1>${htmlSafe(truncate(e.s, max_song_len))}</font>`;
			out += `</td></tr>\n`;
		});
		out += "</table>\n";
	}

	if (pages > 1) {
		out += `<p><table width=100% cellspacing=0 cellpadding=0><tr>`;
		out += `<td align=left width=33%>${page > 1 ? `<a href="${selfLink({ page: String(page - 1) })}">&lt; Previous</a>` : "&nbsp;"}</td>`;
		out += `<td align=center width=34%>Page ${page} of ${pages}</td>`;
		out += `<td align=right width=33%>${page < pages ? `<a href="${selfLink({ page: String(page + 1) })}">Next &gt;</a>` : "&nbsp;"}</td>`;
		out += `</tr></table>\n`;
	}
	out += pageFooter(dir);
	return out;
}

getDirectory(qstr("refresh") === "1")
	.then((dir) => {
		const out = (qstr("list") === "1" || qstr("q") || qstr("genre") || qstr("codec")) ? buildList(dir) : buildIndex(dir);
		sendToClient(socket, "200 OK\nContent-Type: text/html", out);
	})
	.catch((err) => {
		console.error(" * xiph: directory unavailable:", err.message);
		const errpage = wtvshared.doErrorPage(503, "The Xiph radio directory is unavailable right now. Please try again later.", err.message);
		sendToClient(socket, errpage[0], errpage[1]);
	});
