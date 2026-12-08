

headers = `200 OK
Connection: Keep-Alive
wtv-expire-all: wtv-
wtv-expire-all: http
Content-Type: text/html`

data = `<html>
<head>
<display hideoptions nostatus showwhencomplete skipback clearback noscroll fontsize=medium>
<title>HackTV Engaged...</title>
<meta http-equiv=Refresh content="${(wtvshared.parseBool(session_data.get("fast_splash"))) ? "0" : "4"}; url=wtv-home:/home?">
</head>


<body bgcolor="#000000" text="#449944">
<bgsound src="file://ROM/Sounds/Splash.mid">
<center>
<spacer type=block height=88 width=21>
<img src="file://ROM/Images/spacer.gif" height=4><br>
<img src="${minisrv_config.config.service_splash_logo}">
<br><br><br>
<p><br>
<p><br>
<table border=1>
<tr><td width=200>
Minisrv v${minisrv_config.version} ${(minisrv_config.config.git_commit) ? '(git ' + minisrv_config.config.git_commit + ')' : ''}

<tr><td>
Hosted by: ${minisrv_config.config.service_owner}`;

data += `
<tr><td>&rate;
</table>
</center>
</body>
</html>`;