//==============================================================================
// FFAP Frenzy Token Pack
//
// A one-time pack of frenzy tokens, sold as an object. The buyer rezzes it,
// touches it, and the tokens are added to their FFAP account. Then the pack
// deletes itself.
//
// Before selling: get pack codes from the FFAP admin panel, rez each unit,
// touch it and enter one code. Every unit needs its own code. Sell the units
// no-copy and no-modify.
//
// The pack holds no secret other than its own one-time code.
//==============================================================================

//#include "api.lsl"

string  gCode;          // this unit's one-time code
string  gStamper;       // key of the avatar who entered the code
integer gTokens;

integer gChannel;
integer gListen;
key     gReq = NULL_KEY;
string  gReqKind;       // check or claim
string  gTyped;         // code being checked

close_listen()
{
    if (gListen) llListenRemove(gListen);
    gListen = 0;
    llSetTimerEvent(0.0);
}

open_listen()
{
    close_listen();
    gChannel = -1000000 - (integer)llFrand(1000000000.0);
    gListen = llListen(gChannel, "", llGetOwner(), "");
    llSetTimerEvent(120.0);
}

show_status()
{
    if (gCode == "") llSetText("FFAP Token Pack\n(not ready)", <1.0, 0.8, 0.2>, 1.0);
    else llSetText("FFAP Frenzy Token Pack\n" + (string)gTokens + " token(s)\nTouch to claim", <1.0, 1.0, 1.0>, 1.0);
}

default
{
    state_entry()
    {
        gCode = llLinksetDataRead("ffap.pack");
        gStamper = llLinksetDataRead("ffap.pack_by");
        gTokens = (integer)llLinksetDataRead("ffap.pack_tokens");
        gReq = NULL_KEY;
        close_listen();
        show_status();
    }

    on_rez(integer start_param)
    {
        llResetScript();
    }

    touch_start(integer total_number)
    {
        key who = llDetectedKey(0);
        if (who != llGetOwner())
        {
            llRegionSayTo(who, 0, "Only the owner of this pack can claim it.");
            return;
        }
        if (gReq != NULL_KEY) return;

        if (gCode == "" || (string)who == gStamper)
        {
            // The seller preparing a unit.
            string note = "Enter the code for this pack.";
            if (gCode != "") note = "This pack is ready to sell (" + (string)gTokens + " tokens). Enter a different code to replace it, or close this box.";
            open_listen();
            llTextBox(who, note, gChannel);
            return;
        }
        open_listen();
        llDialog(who, "Add " + (string)gTokens + " frenzy token(s) to your FFAP account?\nThe pack is used up.", ["Claim", "Not now"], gChannel);
    }

    listen(integer channel, string name, key id, string message)
    {
        close_listen();
        if (gCode == "" || (string)id == gStamper)
        {
            gTyped = llStringTrim(message, STRING_TRIM);
            if (gTyped == "") return;
            gReqKind = "check";
            gReq = ffap_post_unsigned("/v1/pack/check", ffap_kv("code", gTyped));
            return;
        }
        if (message != "Claim") return;
        gReqKind = "claim";
        gReq = ffap_post_unsigned("/v1/pack/claim", ffap_kv("code", gCode) + "&" + ffap_kv("avatar", (string)llGetOwner()));
    }

    timer()
    {
        close_listen();
    }

    http_response(key request_id, integer status, list metadata, string body)
    {
        if (request_id != gReq) return;
        gReq = NULL_KEY;
        list fields = ffap_fields(body);
        string code = "";
        if (!ffap_ok(status, fields)) code = ffap_error(status, fields);

        if (gReqKind == "check")
        {
            if (code == "NETWORK") llOwnerSay("FFAP did not answer. Touch the pack to try again.");
            else if (code != "") llOwnerSay("That is not a pack code. Touch the pack to try again.");
            else if (ffap_field(fields, 2) == "1") llOwnerSay("That code has already been claimed. Use a fresh one.");
            else
            {
                gCode = gTyped;
                gStamper = (string)llGetOwner();
                gTokens = (integer)ffap_field(fields, 1);
                llLinksetDataWrite("ffap.pack", gCode);
                llLinksetDataWrite("ffap.pack_by", gStamper);
                llLinksetDataWrite("ffap.pack_tokens", (string)gTokens);
                llOwnerSay("Ready: this pack holds " + (string)gTokens + " token(s). Take it into inventory and sell it no-copy and no-modify.");
                show_status();
            }
            gTyped = "";
            return;
        }

        // --- Claim ---
        if (code == "")
        {
            llOwnerSay("Added " + ffap_field(fields, 1) + " frenzy token(s). You now have " + ffap_field(fields, 2)
                + ". Book a frenzy from My Account on your spawner.");
            llDie();
        }
        else if (code == "GONE")
        {
            llOwnerSay("This pack has already been claimed.");
            llDie();
        }
        else
        {
            llOwnerSay("FFAP is not answering right now. Your pack is safe: touch it again in a moment.");
        }
    }
}
