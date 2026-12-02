const minisrv_service_file = true;

// PC Admin realtime API (JSON).
// Disabled unless config.pc_admin.enabled and config.pc_admin.api.enabled are true.
// Auth: "Authorization: Bearer <pc_admin.api.api_key>", client IP must be in pc_admin.ip_whitelist,
// HTTPS required for non-localhost clients unless pc_admin.api.require_https is false.
//
//   /admin/api?cmd=ping
//   /admin/api?cmd=stats                      live server stats + active sessions
//   /admin/api?cmd=log&since=<seq>&limit=<n>  recent console lines after sequence number <seq>
//
// Consumed by: node tools/log_analyzer.js --live https://host:port/admin/api

const adminApi = require(classPath + "/WTVAdminAPI.js");

function reply(status, obj) {
    headers = `${status}
Content-Type: application/json; charset=utf-8
Cache-Control: no-store
X-Content-Type-Options: nosniff`;
    if (status.startsWith('401')) headers += "\nWWW-Authenticate: Bearer";
    data = JSON.stringify(obj);
}

const statusText = { 401: '401 Unauthorized', 403: '403 Forbidden', 404: '404 Not Found', 429: '429 Too Many Requests', 503: '503 Service Unavailable' };
const auth = adminApi.authorize(minisrv_config, wtvshared, socket, request_headers);
if (!auth.ok) {
    reply(statusText[auth.status] || '403 Forbidden', { error: auth.error });
} else {
    const query = request_headers.query || {};
    switch (query.cmd || 'ping') {
        case 'ping':
            reply('200 OK', { ok: true, version: minisrv_config.version, instance: adminApi.instance, capturing: adminApi.installed });
            break;
        case 'stats':
            reply('200 OK', adminApi.buildStats(minisrv_config, wtvshared, ssid_sessions, socket_sessions));
            break;
        case 'log':
            reply('200 OK', adminApi.getLines(query.since, query.limit));
            break;
        default:
            reply('400 Bad Request', { error: 'Unknown cmd. Use ping, stats or log.' });
    }
}
