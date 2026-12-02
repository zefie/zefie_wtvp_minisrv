const minisrv_service_file = true;

// Users can use the built-in Messenger server (address locked to their
// minisrv e-mail address) or one of the configured third-party servers
// (config.messenger_third_party_servers, e.g. Escargot) with their own account.
const sub_username = session_data.getSessionData("subscriber_username") || "";
const stored_email = session_data.getSessionData("messenger_email") || "";
const stored_domain = (session_data.getSessionData("messenger_domain") || "").toLowerCase();
const current_server = wtvshared.getUserMessengerServer(session_data);
const builtin_server = wtvshared.getBuiltinMessengerServer();
const server_choices = [];
if (builtin_server.available || current_server.id === 'builtin') server_choices.push(builtin_server);
wtvshared.getThirdPartyMessengerServers().forEach((s) => server_choices.push(s));
if (wtvshared.isCustomMessengerServerAllowed()) server_choices.push(wtvshared.getCustomMessengerServer(session_data.getSessionData("messenger_custom_host")));
const selected_server = server_choices.find((s) => s.id === request_headers.query.server) || current_server;
const editing_current = (selected_server.id === current_server.id);

let server_links = '';
if (server_choices.length > 1) {
	server_links = '<p>Messenger server:<br>';
	server_choices.forEach((s) => {
		const label = (s.id === 'builtin') ? `${wtvshared.htmlEntitize(s.name)} (built-in)` : wtvshared.htmlEntitize(s.name);
		if (s.id === selected_server.id) server_links += `&#149; <b>${label}</b><br>`;
		else server_links += `&#149; <a href="wtv-setup:/messenger-account?server=${encodeURIComponent(s.id)}">${label}</a><br>`;
	});
}

let address_form = '';
if (selected_server.id === 'builtin') {
	const domain_is_service = (stored_domain === minisrv_config.config.service_name.toLowerCase());
	address_form = `Your Messenger address<form action=validate-messenger-account>
<input type="hidden" name="server" value="builtin">
<p>
${sub_username}<select name="domain">
<option value="${minisrv_config.config.domain_name}"${domain_is_service ? "" : " selected"}>@${minisrv_config.config.domain_name}
</option><option value="${minisrv_config.config.service_name}"${domain_is_service ? " selected" : ""}>@${minisrv_config.config.service_name}
</option></select>
<p>`;
} else {
	const prefill_email = editing_current ? stored_email : "";
	let domain_field;
	if (selected_server.domains.length > 0) {
		domain_field = '<select name="domain">';
		selected_server.domains.forEach((d) => {
			domain_field += `<option value="${wtvshared.htmlEntitize(d)}"${(editing_current && d === stored_domain) ? " selected" : ""}>@${wtvshared.htmlEntitize(d)}
</option>`;
		});
		domain_field += '</select>';
	} else {
		domain_field = `@<INPUT noSubmit name="domain" Value="${wtvshared.htmlEntitize(editing_current ? stored_domain : "")}"
bgcolor=#444444 text=#ffdd33 cursor=#cc9933
TYPE="input" ASCIIONLY SIZE="16" MAXLENGTH="64">`;
	}
	let host_field = '';
	if (selected_server.id === 'custom') {
		host_field = `Server address
<INPUT noSubmit name="host" id="host" Value="${wtvshared.htmlEntitize(selected_server.host || "")}"
bgcolor=#444444 text=#ffdd33 cursor=#cc9933
TYPE="input" ASCIIONLY
SIZE="16"
MAXLENGTH="253"><br>`;
	}
	address_form = `<form action=validate-messenger-account>
<input type="hidden" name="server" value="${wtvshared.htmlEntitize(selected_server.id)}">
${host_field}${(selected_server.id === 'custom') ? "" : wtvshared.htmlEntitize(selected_server.name) + " "}User Name
<INPUT noSubmit name="email" id="email" Value="${wtvshared.htmlEntitize(prefill_email)}"
bgcolor=#444444 text=#ffdd33 cursor=#cc9933
TYPE="input" ASCIIONLY
SIZE="16"
MAXLENGTH="64"><br>
${domain_field}<br>`;
}

headers = `200 OK
Connection: Keep-Alive
Content-Type: text/html`

data = `<!--- *=* Copyright 1996, 1997 WebTV Networks, Inc. All rights reserved. --->
<HTML>
<HEAD>
<TITLE>
Messenger account
</TITLE>
<DISPLAY nologo>
</HEAD>
<sidebar width=110> <table cellspacing=0 cellpadding=0 BGCOLOR=452a36>
<tr>
<td colspan=3 abswidth=104 absheight=4>
<td rowspan=99 width=6 absheight=420 valign=top align=left>
<img src="file://ROM/Cache/Shadow.gif" width=6 height=420>
<tr>
<td abswidth=6>
<td abswidth=92 absheight=76>
<table absheight=76 cellspacing=0 cellpadding=0>
<tr>
<td align=right>
<img src="${minisrv_config.config.service_logo}" width=87 height=67>
</table>
<td abswidth=6>
<tr><td absheight=5 colspan=3>
<table cellspacing=0 cellpadding=0>
<tr><td abswidth=104 absheight=2 valign=middle align=center bgcolor=2e1e26>
<spacer>
<tr><td abswidth=104 absheight=1 valign=top align=left>
<tr><td abswidth=104 absheight=2 valign=top align=left bgcolor=6b4657>
<spacer>
</table>
<tr><td absheight=132>
<tr><td absheight=166 align=right colspan=3>
<img src="ROMCache/SettingsBanner.gif" width=54 height=166>
<tr><td absheight=41>
</table>
</sidebar>
<BODY BGCOLOR="#191919" TEXT="#42CC55" LINK="189CD6" VLINK="189CD6" HSPACE=0 VSPACE=0 FONTSIZE="large"
>
<table cellspacing=0 cellpadding=0>
<tr>
<td abswidth=14>
<td colspan=3>
<table cellspacing=0 cellpadding=0>
<tr>
<td valign=center absheight=80>
<font size="+2" color="E7CE4A"><blackface><shadow>
Messenger account
</table>
<td abswidth=20>
<TR>
<td>
<td WIDTH=205 VALIGN=top ALIGN=left>
<table cellspacing=0 cellpadding=0>
<tr>
<td valign=top>
Type your Messenger account details here.
${(selected_server.id === 'builtin') ? `<p>Your Messenger address is the
same as your WebTV e-mail address.` : `<p>Use your existing
${(selected_server.id === 'custom') ? "Messenger server" : wtvshared.htmlEntitize(selected_server.name)} account.`}
${server_links}
<p>The settings will take effect
the next time you connect to WebTV.
</table>
<TD WIDTH=20>
<TD WIDTH=198 VALIGN=top ALIGN=left>
<table cellspacing=0 cellpadding=0>
<tr>
<td align=left>
${address_form}
Password (8 or more characters${(selected_server.id === 'builtin') ? ", optional" : ""})
<INPUT noSubmit name="password" id="password" Value=""
bgcolor=#444444 text=#ffdd33 cursor=#cc9933
TYPE="password" ASCIIONLY
SIZE="16"
MAXLENGTH="20"></input><br>
Type again to verify
<INPUT noSubmit name="password_verify" id="password_verify" Value=""
bgcolor=#444444 text=#ffdd33 cursor=#cc9933
TYPE="password" ASCIIONLY
SIZE="16"
MAXLENGTH="20">
</table>
<TR>
<TD>
<TD COLSPAN=4 HEIGHT=0 VALIGN=top ALIGN=left>
<tr>
<TD>
<td colspan=4 height=2 valign=middle align=center bgcolor="2B2B2B">
<spacer type=block width=436 height=1>
<tr>
<TD>
<td colspan=4 height=1 valign=top align=left>
<tr>
<TD>
<td colspan=4 height=2 valign=top align=left bgcolor="0D0D0D">
<spacer type=block width=436 height=1>
<TR>
<TD>
<TD COLSPAN=4 HEIGHT=4 VALIGN=top ALIGN=left>
<TR>
<TD>
<TD COLSPAN=2 VALIGN=top ALIGN=left>
<TD VALIGN=top ALIGN=right>
<FONT COLOR="#E7CE4A" SIZE=-1><SHADOW>
<INPUT TYPE=SUBMIT BORDERIMAGE="file://ROM/Borders/ButtonBorder2.bif" action="wtv-setup:/messenger" Value=Cancel NAME="Cancel" USESTYLE NOARGS WIDTH=103>
<spacer type=horizontal width=8>
<INPUT TYPE=SUBMIT BORDERIMAGE="file://ROM/Borders/ButtonBorder2.bif" Value=Done NAME="Done" USESTYLE WIDTH=103>
</SHADOW></FONT></FORM>
<TD>
</TABLE>
</BODY>
</HTML>
`;