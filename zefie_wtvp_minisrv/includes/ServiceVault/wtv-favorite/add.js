const minisrv_service_file = true;

request_is_async = true;

const max_redirects = 3;
let redirects = 0;

// A posted thumbnail smaller than this many bytes is almost certainly a
// blank (solid-color) capture: a solid 70x52 GIF is ~140 bytes, while
// even a simple real page screenshot is several hundred bytes or more.
// Some clients (e.g. the PC Viewer) POST a black capture; those get
// replaced with the page's og:image/icon when one is available.
const BLANK_THUMB_MAX = 350;

function hex_to_ascii(POST)
{
	const hex = POST.toString();
	let str = '';
	for (let n = 0; n < hex.length; n += 2) {
		str += String.fromCharCode(parseInt(hex.slice(n, n + 2), 16));
	}
	return str;
}
let POST, image;

if (request_headers.post_data) {
	POST = request_headers.post_data;
	image = hex_to_ascii(POST);
}

// Fetch a page once and pull out its <title> and a thumbnail image URL
// (og:image, twitter:image, or the page's icon). Used when the client
// did not send a title and/or did not POST a usable thumbnail image.
function getPageInfo(url) {
	return new Promise(function (resolve, reject) {
		let page_title = "Web Page";
		let page_image = null;
		const request_type = (url.slice(0, 5) === "https") ? "https" : "http";
		let proxy_agent = null;
		switch (request_type) {
			case "https":
				proxy_agent = require('https');
				break;
			case "http":
				proxy_agent = require('http');;
				break;
		}
		if (proxy_agent) {
			const options = {
				method: 'GET'
			}
			const request = proxy_agent.get(url, options, (response) => {
				let req_data = '';
				if (response.statusCode === 301 || response.statusCode === 302) {
					redirects++;
					if (redirects < max_redirects) {
						let next_url = response.headers.location;
						try { next_url = new URL(next_url, url).href; } catch (e) { /* keep raw */ }
						resolve(getPageInfo(next_url));
						return;
					}
					else reject(`Too many redirects. Max: ${max_redirects}, Current: ${redirects}`);
				}
				response.on('data', (chunk) => {
					req_data += chunk.toString();
				});

				response.on('end', () => {
					const match = req_data.match(/<title>([^<]*)<\/title>/) // regular expression to parse contents of the <title> tag
					if (match && typeof match[1] === 'string') page_title = match[1];
					page_image = extractPageImage(req_data, url);
					resolve({ title: page_title, image: page_image });
				});
			});

			request.on('error', (error) => {
				console.log(' *** Error getting page info for wtv-favorite', error);
				reject();
			});
		}
	});
}

// Find a thumbnail image URL in page HTML: og:image first, then
// twitter:image, then the page icon. Returns an absolute http(s) URL or null.
function extractPageImage(html, page_url) {
	const patterns = [
		/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
		/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
		/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
		/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i,
		/<link[^>]+rel=["'](?:shortcut icon|icon|apple-touch-icon)["'][^>]+href=["']([^"']+)["']/i,
		/<link[^>]+href=["']([^"']+)["'][^>]+rel=["'](?:shortcut icon|icon|apple-touch-icon)["']/i
	];
	for (const pattern of patterns) {
		const match = html.match(pattern);
		if (match && typeof match[1] === 'string' && match[1]) {
			try {
				const resolved = new URL(match[1], page_url);
				if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
					return resolved.href;
				}
			} catch (e) {
				// not a usable URL, keep looking
			}
		}
	}
	return null;
}

// Last-resort thumbnail: the site's /favicon.ico, but only if it
// actually exists and is an image (verified with a HEAD request).
function probeFavicon(page_url) {
	return new Promise(function (resolve) {
		try {
			const u = new URL('/favicon.ico', page_url);
			const agent = (u.protocol === 'https:') ? require('https') : require('http');
			const req = agent.request(u, { method: 'HEAD' }, (res) => {
				const ct = res.headers['content-type'] || '';
				resolve((res.statusCode === 200 && ct.indexOf('image') === 0) ? u.href : null);
			});
			req.on('error', () => resolve(null));
			req.setTimeout(5000, () => { req.destroy(); resolve(null); });
			req.end();
		} catch (e) {
			resolve(null);
		}
	});
}


// Is a posted thumbnail blank (one solid color)? For GIFs, decode the
// first frame's pixels and check whether one palette index dominates.
// Non-GIF images fall back to a size heuristic (a solid 70x52 GIF is
// ~140 bytes; even a simple real screenshot is several hundred bytes).
function isBlankImage(buf) {
	if (!buf) return false;
	if (buf.slice(0, 6) === 'GIF89a' || buf.slice(0, 6) === 'GIF87a') return isBlankGif(buf);
	return buf.length < BLANK_THUMB_MAX;
}

function isBlankGif(buf) {
	try {
		const w = buf.charCodeAt(6) | (buf.charCodeAt(7) << 8);
		const h = buf.charCodeAt(8) | (buf.charCodeAt(9) << 8);
		if (!w || !h || w > 2000 || h > 2000) return false;
		let p = 13;
		const packed = buf.charCodeAt(10);
		if (packed & 0x80) p += 3 * (1 << ((packed & 0x07) + 1));
		while (p < buf.length) {
			const b = buf.charCodeAt(p);
			if (b === 0x2C) { // image descriptor: decode first frame
				const iw = buf.charCodeAt(p + 5) | (buf.charCodeAt(p + 6) << 8);
				const ih = buf.charCodeAt(p + 7) | (buf.charCodeAt(p + 8) << 8);
				const ipacked = buf.charCodeAt(p + 9);
				let q = p + 10;
				if (ipacked & 0x80) q += 3 * (1 << ((ipacked & 0x07) + 1));
				const lzwMin = buf.charCodeAt(q); q++;
				const data = [];
				while (q < buf.length) {
					const n = buf.charCodeAt(q); q++;
					if (n === 0) break;
					for (let i = 0; i < n; i++) data.push(buf.charCodeAt(q++));
				}
				const indices = gifLzwDecode(data, lzwMin, iw * ih);
				if (!indices) return false;
				const counts = {};
				for (const idx of indices) counts[idx] = (counts[idx] || 0) + 1;
				let max = 0;
				for (const k in counts) if (counts[k] > max) max = counts[k];
				return max / indices.length > 0.98;
			}
			if (b === 0x21) { // extension block: skip its sub-blocks
				p += 2;
				while (p < buf.length) {
					const n = buf.charCodeAt(p); p++;
					if (n === 0) break;
					p += n;
				}
			} else if (b === 0x3B) {
				return false; // trailer, no image found
			} else {
				return false;
			}
		}
		return false;
	} catch (e) {
		return false;
	}
}

function gifLzwDecode(data, minCode, expected) {
	const clear = 1 << minCode, eoi = clear + 1;
	let codeSize = minCode + 1;
	let dict = [];
	function reset() {
		dict = [];
		for (let i = 0; i < clear; i++) dict.push([i]);
		dict.push(null, null); // clear + eoi slots
	}
	reset();
	let bitPos = 0;
	function readCode(size) {
		let code = 0;
		for (let i = 0; i < size; i++) {
			const byte = data[bitPos >> 3] || 0;
			code |= ((byte >> (bitPos & 7)) & 1) << i;
			bitPos++;
		}
		return code;
	}
	const out = [];
	let prev = null;
	while (out.length < expected) {
		const code = readCode(codeSize);
		if (code === clear) { reset(); codeSize = minCode + 1; prev = null; continue; }
		if (code === eoi) break;
		let entry;
		if (code < dict.length && dict[code]) entry = dict[code];
		else if (code === dict.length && prev) entry = prev.concat(prev[0]);
		else return null;
		out.push.apply(out, entry);
		if (prev) {
			dict.push(prev.concat(entry[0]));
			if (dict.length === (1 << codeSize) && codeSize < 12) codeSize++;
		}
		prev = entry;
	}
	return out.length >= expected ? out : null;
}

function getTitle(url) {
	return getPageInfo(url).then(function (info) { return info.title; });
}

async function saveFavorite(favstore, title, folder, imagetype, favurl) {
	let headers, data = '';
	if (!favstore.favstoreExists()) {
		// create favstore if the user hasn't already navigated to favorites
		favstore.createFavstore();
	}
	if (favstore.favstoreExists()) {
		const default_folder = "Personal"; // default to "Personal"
		let favoritenum = 0;

		if (!folder) folder = default_folder;
		if (!favstore.folderExists(folder)) {
			// user did not define a folder, and the default folder does not exist
			// so choose the user's first available folder
			const favfolders = favstore.getFolders();
			if (favfolders.length > 0) folder = favfolders[0];
		}
		if (!folder) {
			// user has no folders, forcefully recreate "Personal"
			folder = default_folder;
			favstore.createTemplateFolder(folder);
		}

		const favarray = favstore.listFavorites(folder);
		favoritenum = Object.keys(favarray).length;

		// did the client POST a thumbnail that is blank (solid color)?
		// (size check alone is not enough: a big solid-black GIF is ~860 bytes)
		const posted_blank = !!(image && isBlankImage(image));
		let replaced_blank = false;

		if (!title || !image || posted_blank) {
			// client did not send a title and/or a usable thumbnail:
			// fetch the page once and fill in what is missing
			// (title and/or og:image/icon/favicon)
			try {
				await getPageInfo(favurl).then(async function (info) {
					if (!title && info.title) {
						title = info.title;
						if (!minisrv_config.config.debug_flags.quiet) console.log(" * Client sent favorite-url without title, got title:", title);
					}
					if (!image || posted_blank) {
						let page_image = info.image;
						if (!page_image) page_image = await probeFavicon(favurl);
						if (page_image) {
							imagetype = "url";
							image = page_image;
							replaced_blank = posted_blank;
							if (!minisrv_config.config.debug_flags.quiet) console.log(posted_blank ?
								" * Client sent blank thumbnail, using page image:" :
								" * Client sent favorite-url without thumbnail, using page image:", image);
						}
					}
				});
			} catch (e) {
				console.error(" * Error: Client sent favorite-url without title/thumbnail, and we could not get page info from the server:", e);
            }
		}

		if (!image || (posted_blank && !replaced_blank)) {
			// no thumbnail at all, or a blank one with nothing better
			// found: use the default thumbnail (black with a heart)
			imagetype = "url";
			image = "canned/favorite_default.gif"
		}

		if (favoritenum === minisrv_config.services[service_name].max_favorites_per_folder) {
			headers = `400 You can only have ${minisrv_config.services[service_name].max_favorites_per_folder} favorites in a folder. Discard some favorites or choose a different folder, then try again.`
		} else {

			const createresult = favstore.createFavorite(title, favurl, folder, image, imagetype);
			if (!createresult) { // true if fail
				headers = `200 OK
wtv-expire: wtv-favorite:/serve-browser?favorite_folder_name=${folder}`
			} else {
				const err = wtvshared.doErrorPage(500, null, "Failed to create favorite");
				headers = err[0];
				data = err[1];
            }

			sendToClient(socket, headers, data);
		}
	} else {
		const err = wtvshared.doErrorPage(500, null, "Favorite store does not exist");
		headers = err[0];
		data = err[1];
		sendToClient(socket, headers, data);
	}
}


const title = request_headers.query['favorite-title'];
let folder = request_headers.query['favorite-category'];
if (folder) folder = folder.replaceAll("+", " ")
const imagetype = request_headers.query['favorite-thumbnail-type']
const favurl = request_headers.query['favorite-url'];

saveFavorite(session_data.favstore, title, folder, imagetype, favurl);
