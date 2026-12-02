const minisrv_service_file = true;
let errpage, email_local, email_domain;

let server = wtvshared.getMessengerServerById(request_headers.query.server, session_data) || wtvshared.getUserMessengerServer(session_data);
let custom_host = null;
if (server.id === 'custom') {
    custom_host = (request_headers.query.host || "").trim().toLowerCase();
    server = wtvshared.getCustomMessengerServer(custom_host);
}
const password = request_headers.query.password || "";
// Cancel has its own action (wtv-setup:/messenger), so it only lands here
// from a box that sends every submit button. Done wins when both are sent,
// so a bad password still gets its error instead of a silent redirect.
const cancelled = (request_headers.query.Cancel !== undefined && request_headers.query.Done === undefined);

if (cancelled) {
    // nothing to check
} else if (server.id === 'builtin') {
    // Built-in server: the Messenger address is locked to the user's minisrv
    // e-mail address. The local part is always the subscriber username, and the
    // domain must be one of this server's configured domains (full or short form).
    email_local = session_data.getSessionData("subscriber_username") || "";
    email_domain = (request_headers.query.domain || minisrv_config.config.domain_name).trim().toLowerCase();

    if (!email_local) errpage = wtvshared.doErrorPage(400, "You must be logged in to set up Messenger.");
    else if (!server.domains.includes(email_domain)) errpage = wtvshared.doErrorPage(400, "Please choose one of the address forms shown and try again.");
} else {
    // Third-party server: the user brings their own account on that service.
    email_local = (request_headers.query.email || "").trim();
    email_domain = (request_headers.query.domain || server.domains[0] || "").trim().toLowerCase();
    // Allow typing the full address into the User Name box
    if (email_local.includes("@")) {
        const at = email_local.lastIndexOf("@");
        if (server.domains.length === 0 || server.domains.includes(email_local.slice(at + 1).toLowerCase())) {
            email_domain = email_local.slice(at + 1).toLowerCase();
        }
        email_local = email_local.slice(0, at);
    }

    if (server.id === 'custom' && !wtvshared.isValidMessengerHost(custom_host)) errpage = wtvshared.doErrorPage(400, "Please enter a valid Messenger server address.");
    else if (email_local.length < 2) errpage = wtvshared.doErrorPage(400, "Your User Name includes at least 2 characters.");
    else if (email_local.length > 64) errpage = wtvshared.doErrorPage(400, "Your User Name includes less than 65 characters.");
    else if (!/^[A-Za-z0-9._+-]+$/.test(email_local)) errpage = wtvshared.doErrorPage(400, "Your User Name contains invalid characters.");
    else if (!email_domain || !/^[a-z0-9.-]+$/.test(email_domain)) errpage = wtvshared.doErrorPage(400, "Please enter a valid Messenger domain.");
    else if (server.domains.length > 0 && !server.domains.includes(email_domain)) errpage = wtvshared.doErrorPage(400, "Please choose one of the address forms shown and try again.");
}

// The built-in server never asks the box for this password (the service
// hashes the MSNP challenge itself), so it is optional there: left empty,
// the existing secret is kept, or one is generated.
const password_optional = (server.id === 'builtin' && password.length === 0 && !request_headers.query.password_verify);

if (!cancelled && !errpage && !password_optional) {
    if (password.length < 8) errpage = wtvshared.doErrorPage(400, "Your password includes at least 8 characters.");
    else if (password.length > 20) errpage = wtvshared.doErrorPage(400, "Your password includes less than 21 characters.");
    else if (password !== request_headers.query.password_verify) errpage = wtvshared.doErrorPage(400, "The passwords you entered did not match. Please check them any try again.");
}

if (cancelled) {
    // Cancel button (in case the box sends the form here instead of to its own action)
    headers = `300 OK
Location: wtv-setup:/messenger`;
} else if (errpage) {
    headers = errpage[0];
    data = errpage[1];
} else {
    const encryptedpass = password_optional ?
        (session_data.getSessionData("messenger_password") || session_data.encryptPassword(wtvshared.generateString(16))) :
        session_data.encryptPassword(password);

    session_data.setSessionData("messenger_server", server.id);
    if (server.id === 'custom') session_data.setSessionData("messenger_custom_host", custom_host);
    session_data.setSessionData("messenger_password", encryptedpass);
    session_data.setSessionData("messenger_email", email_local);
    session_data.setSessionData("messenger_domain", email_domain);
    session_data.saveSessionData();

    // Send the new account now so the box reconnects with it (no relogin)
    headers = `300 OK
wtv-expire-all: wtv-setup:/messenger-account
wtv-expire-all: wtv-setup:/validate-messenger-account
wtv-expire: wtv-setup:/messenger
${wtvshared.getMessengerAccountHeaders(session_data)}Location: wtv-setup:/messenger`
}
