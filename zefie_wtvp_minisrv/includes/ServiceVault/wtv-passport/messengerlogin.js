const minisrv_service_file = true;

headers = `200 OK
Connection: Keep-Alive
wtv-encrypted: true
Expires: Wed, 09 Oct 1991 22:00:00 GMT
Content-Type: text/plain`

wtvshared.ensureMessengerDefaults(session_data);
const messenger_email = session_data.getSessionData("messenger_email");
const messenger_password = session_data.getSessionData("messenger_password");

if (messenger_email && messenger_password) {
	const email = messenger_email + "%40" + session_data.getSessionData("messenger_domain");
	const password = session_data.decryptPassword(messenger_password);
	const challenge = request_headers.request.split('?')[1];

	if (request_headers.request.split('?')[1].slice(0, 3) !== "ct=") {
		console.log(" *** Logging into Messenger via MSNP3")
		data = crypto.createHash('md5').update(request_headers.request.split('?')[1] + password).digest("hex");
	} else {
		console.log(" *** Logging into Messenger via MSNP8")
		const messenger_server = wtvshared.getUserMessengerServer(session_data);
		const passport_rdr_url = (messenger_server && messenger_server.passport_rdr_url) || 'https://msnmsgr.escargot.chat/rdr/pprdr.asp';
		request_is_async = true; // Make us async
		const request = https.get(passport_rdr_url, (response) => {
			let req_data = '';
			response.on('data', (chunk) => {
				req_data += chunk.toString();
			});

			response.on('end', () => {
				const passporturls = response.headers['passporturls'].split("DALogin=")[1];
				request.end();
				const options = {
					method: 'GET',
					headers: { "Authorization": "Passport1.4 OrgVerb=GET,OrgURL=http%3A%2F%2Fmessenger%2Emsn%2Ecom,sign-in=" + email + ",pwd=" + wtvshared.escape(password) + "," + challenge }
				}
				const request2 = https.get(passporturls, options, (response) => {
					let req_data = '';
					response.on('data', (chunk) => {
						req_data += chunk.toString();
					});

					response.on('end', () => {
						let pp = response.headers['authentication-info'];
						pp = pp.split("from-PP='")[1];
						pp = pp.split("'")[0];
						data = pp;
						sendToClient(socket, headers, data);
					});
				});
				request2.on('error', (error) => {
					data = "200: OK";
					console.error(' *** Error (Stage 1)', error);
				});

			});
		});

		request.on('error', (error) => {
			data = "200: OK";
			console.error(' *** Error (Stage 1)', error);
		});
	}
} else {
	data = "200: OK";
}