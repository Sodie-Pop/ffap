//==============================================================================
// FFAP core: this object's key, request signing and enrollment.
// Included by every FFAP script that signs requests. See docs/protocol.md.
//
// A script that includes this must be distributed NO-MODIFY: it contains the
// build secret. That secret alone cannot move F$; it only lets a script enroll
// together with a one-time code issued to the object's owner.
//
// The including script must declare, above the include:
//     string FFAP_KIND = "terminal";   // or "spawner", "vendor", "seller"
// and include "enroll_state.lsl" after its own states.
//==============================================================================

//#include "api.lsl"

string  FFAP_BUILD        = "@@BUILD_ID@@";
string  FFAP_BUILD_SECRET = "@@BUILD_SECRET@@";
string  FFAP_LSD_PASS     = "@@LSD_PASS@@";

// This object's own identity, issued by the server at enrollment and kept in
// protected linkset data so it survives script resets.
string  gFfapKeyId;
string  gFfapSecret;

// Used only by the ffap_unenrolled state.
integer gFfapEnrollChannel;
integer gFfapEnrollListen;
key     gFfapEnrollReq = NULL_KEY;

// TRUE if this object has a key. Call in state_entry before any request.
integer ffap_load_key()
{
    gFfapKeyId  = llLinksetDataReadProtected("ffap.key_id", FFAP_LSD_PASS);
    gFfapSecret = llLinksetDataReadProtected("ffap.secret", FFAP_LSD_PASS);
    return (gFfapKeyId != "" && gFfapSecret != "");
}

ffap_store_key(string keyId, string secret)
{
    llLinksetDataWriteProtected("ffap.key_id", keyId, FFAP_LSD_PASS);
    llLinksetDataWriteProtected("ffap.secret", secret, FFAP_LSD_PASS);
    gFfapKeyId = keyId;
    gFfapSecret = secret;
}

ffap_forget_key()
{
    llLinksetDataDeleteProtected("ffap.key_id", FFAP_LSD_PASS);
    llLinksetDataDeleteProtected("ffap.secret", FFAP_LSD_PASS);
    gFfapKeyId = "";
    gFfapSecret = "";
}

// TRUE if this error code means the server no longer accepts this object's key.
// The script should then call ffap_forget_key() and llResetScript() so the owner can enroll again.
integer ffap_key_rejected(string code)
{
    return (code == "REVOKED" || code == "OWNER_CHANGED" || code == "BAD_SIGNATURE");
}

// Sends a signed POST. Returns the request id for http_response.
// path starts with "/v1/". body is "a=1&b=2" built with ffap_kv.
key ffap_post(string path, string body)
{
    string ts = (string)llGetUnixTime();
    string nonce = (string)llGenerateKey();
    string sig = llHMAC(gFfapSecret, "POST\n" + path + "\n" + ts + "\n" + nonce + "\n" + body, "sha256");
    return llHTTPRequest(FFAP_API + path,
        [HTTP_METHOD, "POST",
         HTTP_MIMETYPE, "application/x-www-form-urlencoded",
         HTTP_BODY_MAXLENGTH, 4096,
         HTTP_VERIFY_CERT, TRUE,
         HTTP_CUSTOM_HEADER, "X-FFAP-Auth", "v1 " + gFfapKeyId + " " + ts + " " + nonce + " " + sig],
        body);
}

// Asks the server for this object's key, using a one-time code the owner got
// from an FFAP terminal. The reply is "OK|key_id|secret".
key ffap_enroll(string code, string kind)
{
    string ts = (string)llGetUnixTime();
    string objectKey = (string)llGetKey();
    string ownerKey = (string)llGetOwner();
    string proof = llHMAC(FFAP_BUILD_SECRET,
        "enroll\n" + code + "\n" + kind + "\n" + objectKey + "\n" + ownerKey + "\n" + ts, "sha256");
    return ffap_post_unsigned("/v1/enroll",
        ffap_kv("code", code) + "&" + ffap_kv("kind", kind) + "&" + ffap_kv("build", FFAP_BUILD)
        + "&" + ffap_kv("object_key", objectKey) + "&" + ffap_kv("owner_key", ownerKey)
        + "&" + ffap_kv("ts", ts) + "&" + ffap_kv("proof", proof));
}
