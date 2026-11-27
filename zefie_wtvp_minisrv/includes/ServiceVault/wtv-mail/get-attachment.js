const minisrv_service_file = true;

let errpage, message;
const messageid = request_headers.query.message_id;
const attachment_id = parseInt(request_headers.query.attachment_id);
if (!attachment_id && attachment_id !== 0) errpage = wtvshared.doErrorPage(400, "Attachment ID required.");
else {
    message = session_data.mailstore.getMessageByID(messageid);
    if (!message) errpage = wtvshared.doErrorPage(400, "Invalid Message ID");
    else {
        if (!message.attachments) message.attachments = []; // backwards compat
        if (attachment_id < 0 || attachment_id >= message.attachments.length) errpage = wtvshared.doErrorPage(400, "Invalid Attachment ID");       
    }
}

if (!errpage) {
    // attachments are stored as {mime, content} (current) or {'Content-Type', data} (legacy)
    const attachment = message.attachments[attachment_id];
    headers = `200 OK
Content-Type: ${attachment['Content-Type'] || attachment.mime}`;
    data = new Buffer.from(attachment.data || attachment.content, (attachment.is_base64 === false) ? 'latin1' : 'base64');
}