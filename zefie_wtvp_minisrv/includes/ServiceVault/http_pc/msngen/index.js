var minisrv_service_file = true;

/* ====================================================================
   MSN Messenger Installer Generator   (minisrv service, /msngen)
   --------------------------------------------------------------------
   Two jobs:
     1. No (or incomplete) query string  -> show the HTML form page.
     2. ?server=.. (plus custom_host for a custom server) -> append
        the chosen server to a copy of the installer template and
        send it as a download.

   The installer template (HackTV-Messenger-Setup.exe, stored here as
   .exe.gz) reads a 64-byte config trailer from the end of its own
   .exe at runtime: magic "HTVMSN1:" + the server host/IP padded
   with spaces. That is how one template serves every server.

   FILE MAP  (search for the banner text to jump to a section)
     1. SETTINGS ............ servers, installer file, trailer format
     2. SMALL HELPERS ....... error page, host check, trailer builder
     3. DOWNLOAD BUILDER .... installer copy + trailer -> download
     4. FORM PAGE ........... builds the HTML page
     5. ENTRY POINT ......... decides which of the two jobs to run
   ==================================================================== */


/* ====================================================================
   1. SETTINGS  (edit these to add or change options)
   ==================================================================== */

// Installer template in /msngen (stored as .exe.gz)
var INSTALLER_FILE = "HackTV-Messenger-Setup.exe";

// Known-good md5 of the stock installer template. The download is
// refused if the unpacked .exe does not match. (Rebuild the template
// with makensis -> update this.)
var INSTALLER_MD5 = "f1a5b0ece39b7dc5d3fe62eb10d10b76";

// Server drop-down: option value -> { name, host }.
// host: null means "custom": the address comes from the custom_host
// form field instead.
var servers = {
    0: { "name": "ZefieTV", "host": "204.11.163.156" },
    1: { "name": "HackTV", "host": "71.244.121.234" },
    2: { "name": "Custom server", "host": null }
}

// Config trailer appended to the installer copy (see header).
// Layout: magic (8 bytes) + host padded with spaces to 64 bytes total.
var TRAILER_MAGIC = "HTVMSN1:";
var TRAILER_SIZE = 64;
var HOST_MAX = TRAILER_SIZE - TRAILER_MAGIC.length; // 56


/* ====================================================================
   2. SMALL HELPERS
   ==================================================================== */

// 500 error page in the { headers, data } shape used by section 5
function errorResult() {
    var errpage = wtvshared.doErrorPage("500", null, socket.minisrv_pc_mode);
    return { headers: errpage[0], data: errpage[1] };
}

// A server address we are willing to bake into an installer:
// letters, digits, dots and hyphens only, 1..56 chars. Returns the
// cleaned host, or null if it does not pass.
function sanitizeHost(host) {
    host = String(host || "").trim();
    if (host.length < 1 || host.length > HOST_MAX) return null;
    if (!/^[A-Za-z0-9.-]+$/.test(host)) return null;
    if (host.indexOf("..") !== -1) return null;
    if (host.charAt(0) === "." || host.charAt(0) === "-") return null;
    if (host.charAt(host.length - 1) === "." || host.charAt(host.length - 1) === "-") return null;
    return host;
}

// Which server the form starts on: the entry whose host matches this
// minisrv's service_ip, otherwise the custom entry pre-filled with
// service_ip. Returns { key, custom_host }.
function pickDefaultServer() {
    var service_ip = String(minisrv_config.config.service_ip || "").trim();
    var custom_key = null;
    var keys = Object.keys(servers);
    for (var i = 0; i < keys.length; i++) {
        var srv = servers[keys[i]];
        if (srv.host && srv.host === service_ip) return { key: keys[i], custom_host: "" };
        if (!srv.host && custom_key === null) custom_key = keys[i];
    }
    // sanitizeHost only lets [A-Za-z0-9.-] through, so the value is safe to put in the HTML
    if (custom_key !== null) return { key: custom_key, custom_host: sanitizeHost(service_ip) || "" };
    return { key: keys[0], custom_host: "" };
}

// The 64-byte config trailer: magic + host padded with spaces
function makeTrailer(host) {
    var trailer = Buffer.alloc(TRAILER_SIZE, 0x20);
    trailer.write(TRAILER_MAGIC, 0, "ascii");
    trailer.write(host, TRAILER_MAGIC.length, "ascii");
    return trailer;
}


/* ====================================================================
   3. DOWNLOAD BUILDER  (installer copy + server trailer -> download)
   Returns { headers, data }
   ==================================================================== */

function buildInstallerDownload(query) {
    // --- which server ---
    var srv = servers[query.server];
    if (!srv) return errorResult();
    var host = srv.host || sanitizeHost(query.custom_host);
    if (!host) return errorResult();

    // --- unpack the template and make sure it is the stock file ---
    var installer_gz = wtvshared.getServiceDep("/msngen/" + INSTALLER_FILE + ".gz");
    if (!installer_gz) {
        console.error(INSTALLER_FILE + ".gz not found in the /msngen service folder");
        return errorResult();
    }
    var installer_data = null;
    try {
        installer_data = zlib.gunzipSync(installer_gz);
    } catch (e) {
        console.error(INSTALLER_FILE + ".gz could not be unpacked:", e.message);
        return errorResult();
    }
    var installer_md5 = crypto.createHash('md5').update(installer_data).digest("hex");
    if (installer_md5 != INSTALLER_MD5) {
        console.error(INSTALLER_FILE, "md5sum error. expected:", INSTALLER_MD5, ", got:", installer_md5)
        return errorResult();
    }

    // --- append the server trailer ---
    var out = Buffer.concat([installer_data, makeTrailer(host)]);

    // --- download name: ZefieTV-Messenger-Setup.exe, HackTV-..., Custom-... ---
    var filename = (srv.host ? srv.name : "Custom") + "-Messenger-Setup.exe";

    return {
        headers: "200 OK\nContent-Type: application/octet-stream\nContent-Disposition: attachment; filename=\"" + filename + "\"",
        data: out
    };
}


/* ====================================================================
   4. FORM PAGE  (the HTML the browser shows)
   The page is cut into fixed pieces (PAGE_*) with the server options
   built in between.
   ==================================================================== */

// Pre-selected server (and custom address) based on service_ip
var default_server = pickDefaultServer();

// --- fixed piece 1: <head>, scripts, form down to the Server <select> ---
var PAGE_TOP = `<html>
<head>
<title>zefie minisrv v${minisrv_config.version}</title>
<style type="Text/css">
table, td {
    border: 1px dotted;
}
td {
    padding: 5px;
    vertical-align: text-top;
}
</style>
</head>
<script>
window.onload = function() {
    updateCustomHost();
}

// Show the custom address field only when "Custom server" is picked
function updateCustomHost() {
    var server_select = document.getElementById('server');
    var custom_row = document.getElementById('custom_host_row');
    var selected = server_select[server_select.selectedIndex];
    custom_row.style.display = (selected.getAttribute('data-custom') == '1') ? 'table-row' : 'none';
}

function validateForm() {
    var server_select = document.getElementById('server');
    var selected = server_select[server_select.selectedIndex];
    if (selected.getAttribute('data-custom') == '1') {
        var host = document.getElementById('custom_host').value.trim();
        if (!/^[A-Za-z0-9.-]{1,56}$/.test(host)) {
            alert("Please enter a valid server address (IP or hostname) and try again.");
            return;
        }
    }
    document.getElementById('msngen').submit();
}
</script>
<body bgcolor="#000000" text="#449944">
<p>
Welcome to the zefie minisrv v${minisrv_config.version} PC Services<Br>
<hr>
<form method="GET" id="msngen">
<table>
<tr>
<td><strong>Server:</strong></td>
<td>
<select name="server" id="server" onchange="updateCustomHost()">
`;

// --- fixed piece 2: end of the Server <select>, custom address row, notes, submit ---
var PAGE_BOTTOM = `
</select><br>
<em>Pick the Messenger server this copy of MSN Messenger should sign in to.<br>
The installer comes pre-pointed at it, no registry editing needed.</em>
</td>
</tr>
<tr id="custom_host_row" style="display:none;">
<td><strong>Server Address:</strong></td>
<td><input name="custom_host" id="custom_host" maxlength="56" value="${default_server.custom_host}" placeholder="e.g. 203.0.113.9 or messenger.example.com"><br>
<em>The IP address or hostname of your Messenger server<br>
(the one running minisrv with WTVMessenger, port 1863).</em>
</td>
</tr>
<tr>
<td><strong>Before you sign in:</strong></td>
<td>
<em>You need an account on that server with Messenger set up: on your WebTV<br>
(or emulator), open the Messenger account page and set your Messenger<br>
password (8-20 characters). Then sign in on the PC with your full address,<br>
like <strong>yourname@zefie.net</strong> (ZefieTV) or <strong>yourname@webtv.is-leet.com</strong> (HackTV).</em><br>
<br>
<em>PC sign-in always uses the full dotted form, even if you saved the<br>
short form (@HackTV) on the account page. Buddies can be added with<br>
either form — type their address exactly the way they saved it,<br>
because the two forms are separate identities. The README installed<br>
with Messenger explains this in full.</em><br>
<br>
<em>Windows may show a "Windows protected your PC" warning the first time<br>
you run the installer, because it is not code-signed. Click <strong>More info</strong>,<br>
then <strong>Run anyway</strong>.</em>
</td>
</tr>
<tr>
<td colspan="2" style="text-align: right">
<br>
<input type="button" onclick="validateForm()" value="Get Messenger Installer">
</table>
</form>
</body>
</html>`;

// The <option>s inside the Server <select> (one per entry in `servers`;
// the default_server entry is pre-selected, custom entries get data-custom="1")
function buildServerOptions() {
    var options = "";
    Object.keys(servers).forEach((k) => {
        var srv = servers[k];
        var label = srv.host ? (srv.name + " (" + srv.host + ")") : (srv.name + "...");
        options += `<option value="${k}"${srv.host ? "" : ' data-custom="1"'}${k === default_server.key ? " selected" : ""}>${label}</option>\n`;
    });
    return options;
}

// Assembles the whole page. Returns { headers, data }
function buildFormPage() {
    var page = PAGE_TOP;
    page += buildServerOptions();
    page += PAGE_BOTTOM;

    return { headers: "200 OK\nContent-Type: text/html", data: page };
}


/* ====================================================================
   5. ENTRY POINT
   Download if a server was picked (plus an address for a custom
   server), otherwise show the form. minisrv reads `headers` and
   `data`.
   ==================================================================== */

var picked_server = servers[request_headers.query.server];
var response = (picked_server && (picked_server.host || request_headers.query.custom_host))
    ? buildInstallerDownload(request_headers.query)
    : buildFormPage();

headers = response.headers;
data = response.data;
