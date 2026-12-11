const minisrv_service_file = true;

headers = `200 OK
Connection: Keep-Alive
wtv-expire-all: wtv-
wtv-expire-all: http
Content-Type: text/html`

// HackTV Viewer 2.8 fix (2026-12-06): the patched MSNTV Viewer 2.8 never
// fires a meta refresh whose target URL ends in "?" (wtv-home:/home?), so it
// stalls on this splash forever. Real boxes and the 2.5 Viewer handle the
// "?" fine, so only drop it for the 2.8 Viewer. The match is "WebTV/2.8 ("
// (with space-paren): the patched 2.8 Viewer's UA is "WebTV/2.8 (compatible;
// ...", while the 2.5 HE firmware reports "WebTV/2.8.2 (...)" — which also
// contains "WebTV/2.8" but must keep the stock "?" target. Everyone else
// gets the stock target, byte-identical. request_headers['User-Agent'] can
// be an array (the Viewer sends a second UA header next to the firmware's),
// so stringify before testing.
let _splash_ua = '';
if (typeof request_headers !== 'undefined' && request_headers) {
    Object.keys(request_headers).forEach(function (_k) {
        if (_k.toLowerCase() === 'user-agent') _splash_ua = String(request_headers[_k] || '');
    });
}
const _splash_refresh_url = (_splash_ua.indexOf('WebTV/2.8 (') !== -1) ? 'wtv-home:/home' : 'wtv-home:/home?';

data = `<html>
<head>
<display hideoptions nostatus showwhencomplete skipback clearback fontsize=medium>
<title>Engaging zefie...</title>
<meta http-equiv=Refresh content="${(wtvshared.parseBool(session_data.getSessionData("fast_splash"))) ? "0" : "4"}; url=${_splash_refresh_url}">
</head>
<body bgcolor="#000000" text="#449944">
<bgsound src="file://ROM/Sounds/Splash.mid">
<center>
<spacer type=block height=88 width=21>
<img src="file://ROM/Images/spacer.gif" height=4><br>
<img src="${minisrv_config.config.service_splash_logo}">
<br><br><br>
<p><br>
<p><br>`;
if (minisrv_config.config.show_detailed_splash) {
    data += `<table border>
<tr><td>
${minisrv_config.config.service_name} Mini Service hosted by ${minisrv_config.config.service_owner}
<tr><td>
minisrv v${minisrv_config.version} ${(minisrv_config.config.git_commit) ? '(git ' + minisrv_config.config.git_commit + ')' : ''}
<tr><td>Connected: &rate;
</table>`;
}
data += `
</center>
</body>
</html>`;