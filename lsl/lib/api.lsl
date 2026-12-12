//==============================================================================
// FFAP api: server address, request bodies and reply parsing.
// Holds no secrets. Included on its own by scripts that never sign anything
// (cards), and through core.lsl by everything else. See docs/protocol.md.
//==============================================================================

string  FFAP_API = "@@API_BASE@@";

// One "name=value" pair for a request body. Join pairs with "&".
string ffap_kv(string name, string value)
{
    return name + "=" + llEscapeURL(value);
}

// Sends a POST that carries no object signature. Returns the request id.
key ffap_post_unsigned(string path, string body)
{
    return llHTTPRequest(FFAP_API + path,
        [HTTP_METHOD, "POST",
         HTTP_MIMETYPE, "application/x-www-form-urlencoded",
         HTTP_BODY_MAXLENGTH, 4096,
         HTTP_VERIFY_CERT, TRUE],
        body);
}

// Splits a reply into fields. Field 0 is "OK" or "ERR".
list ffap_fields(string body)
{
    return llParseStringKeepNulls(body, ["|"], []);
}

// Field i of a reply, decoded. For an error, field 1 is the code and field 2 the message.
string ffap_field(list fields, integer i)
{
    return llUnescapeURL(llList2String(fields, i));
}

// TRUE if the reply is a success.
integer ffap_ok(integer status, list fields)
{
    return (status == 200 && llList2String(fields, 0) == "OK");
}

// The error code of a failed reply, or "NETWORK" if the server did not answer properly.
string ffap_error(integer status, list fields)
{
    if (llList2String(fields, 0) == "ERR") return llList2String(fields, 1);
    return "NETWORK";
}
