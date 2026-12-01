const minisrv_service_file = true;


headers = `200 OK
Content-type: text/plain
minisrv-no-mail-count: true`

const fail = '0';
const ok = '1';

// TODO: logic to check if account exists
// All this does is some sanity checks for now
// but does not verify the account exists

if (request_headers.query.address) {
    const address_split = request_headers.query.address.split("@");
    const domain = (address_split[1] || "").toLowerCase();
    // Accept this server's own domains (from config), matching the
    // addresses the mail/Messenger pages display and accept, plus the
    // domains of configured third-party Messenger servers (e.g. Escargot),
    // plus any federated peer Messenger domains (msnserver peers config)
    // so cross-server buddy addresses verify too.
    const local_domains = [
        minisrv_config.config.domain_name.toLowerCase(),
        minisrv_config.config.service_name.toLowerCase()
    ];
    for (const srv of wtvshared.getThirdPartyMessengerServers()) {
        for (const d of srv.domains) local_domains.push(d);
    }
    const msn_peers = (minisrv_config.services.msnserver || {}).peers || [];
    for (const peer of msn_peers) {
        for (const d of (peer.domains || [])) local_domains.push(String(d).toLowerCase());
    }
    if (!local_domains.includes(domain)) data = fail
    else data = ok;
} else {
    data = fail;
}
