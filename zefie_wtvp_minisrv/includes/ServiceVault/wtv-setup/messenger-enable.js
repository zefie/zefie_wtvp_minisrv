const minisrv_service_file = true;
let justenabled, enablestatus;

let account_headers = "";

if (session_data.getSessionData("messenger_enabled") != 1) {
	// Turning on with no account set up uses <user>@<service name> on the
	// built-in server, and tells the box now (no reconnect needed).
	wtvshared.ensureMessengerDefaults(session_data);
	account_headers = wtvshared.getMessengerAccountHeaders(session_data);
	session_data.setSessionData("messenger_enabled", 1);
	session_data.saveSessionData();
	justenabled = "true";
	enablestatus = "1";
} else {
	session_data.setSessionData("messenger_enabled", 0);
	session_data.saveSessionData();
	justenabled = "false"
	enablestatus = "0"
}

headers = `300 OK
Content-type: text/html
wtv-expire: wtv-setup:/messenger
Location: wtv-setup:/messenger?just_enabled=${justenabled}
${account_headers}wtv-messenger-enable: ${enablestatus}
`;
