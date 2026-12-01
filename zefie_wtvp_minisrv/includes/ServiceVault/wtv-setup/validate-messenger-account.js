const minisrv_service_file = true;
let errpage;

// The Messenger address is locked to the user's minisrv e-mail address:
// the local part is always the subscriber username, and the domain must
// be one of this server's configured domains (full or short form).
const email_local = session_data.getSessionData("subscriber_username") || "";
const email_domain = (request_headers.query.domain || minisrv_config.config.domain_name).trim().toLowerCase();
const local_domains = [
    minisrv_config.config.domain_name.toLowerCase(),
    minisrv_config.config.service_name.toLowerCase()
];

if (!email_local) errpage = wtvshared.doErrorPage(400, "You must be logged in to set up Messenger.");
else if (!local_domains.includes(email_domain)) errpage = wtvshared.doErrorPage(400, "Please choose one of the address forms shown and try again.");
else if (request_headers.query.password.length < 8) errpage = wtvshared.doErrorPage(400, "Your password includes at least 8 characters.");
else if (request_headers.query.password.length > 20) errpage = wtvshared.doErrorPage(400, "Your password includes less than 21 characters.");
else if (request_headers.query.password !== request_headers.query.password_verify) errpage = wtvshared.doErrorPage(400, "The passwords you entered did not match. Please check them any try again.");

if (errpage) {
    headers = errpage[0];
    data = errpage[1];
} else {
    const encryptedpass = session_data.encryptPassword(request_headers.query.password);

    session_data.setSessionData("messenger_password", encryptedpass);
    session_data.setSessionData("messenger_email", email_local);
    session_data.setSessionData("messenger_domain", email_domain);
    session_data.saveSessionData();

    headers = `300 OK
wtv-expire-all: wtv-setup:/messenger-account
wtv-expire-all: wtv-setup:/validate-messenger-account
Location: wtv-setup:/messenger`
}
