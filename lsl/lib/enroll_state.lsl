//==============================================================================
// State an FFAP object sits in until its owner has enrolled it.
// Include this after the script's own states. The script's default state_entry
// starts with:
//     if (!ffap_load_key()) { state ffap_unenrolled; }
//==============================================================================
state ffap_unenrolled
{
    state_entry()
    {
        llSetTimerEvent(0.0);
        llSetText("FFAP " + FFAP_KIND + "\nNot set up yet.\nOwner: touch to enter your code.", <1.0, 0.8, 0.2>, 1.0);
    }

    on_rez(integer start_param)
    {
        llResetScript();
    }

    changed(integer change)
    {
        if (change & CHANGED_OWNER) llResetScript();
    }

    touch_start(integer total_number)
    {
        if (llDetectedKey(0) != llGetOwner()) return;
        if (gFfapEnrollListen) llListenRemove(gFfapEnrollListen);
        gFfapEnrollChannel = -1000000 - (integer)llFrand(1000000000.0);
        gFfapEnrollListen = llListen(gFfapEnrollChannel, "", llGetOwner(), "");
        llSetTimerEvent(180.0);
        llTextBox(llGetOwner(),
            "Enter the FFAP enrollment code for this " + FFAP_KIND + ".\nGet a code from any FFAP terminal. It works once and lasts 15 minutes.",
            gFfapEnrollChannel);
    }

    listen(integer channel, string name, key id, string message)
    {
        llListenRemove(gFfapEnrollListen);
        gFfapEnrollListen = 0;
        llSetTimerEvent(0.0);
        string code = llStringTrim(message, STRING_TRIM);
        if (code == "") return;
        llOwnerSay("Contacting FFAP...");
        gFfapEnrollReq = ffap_enroll(code, FFAP_KIND);
    }

    timer()
    {
        llSetTimerEvent(0.0);
        if (gFfapEnrollListen) llListenRemove(gFfapEnrollListen);
        gFfapEnrollListen = 0;
    }

    http_response(key request_id, integer status, list metadata, string body)
    {
        if (request_id != gFfapEnrollReq) return;
        gFfapEnrollReq = NULL_KEY;
        list fields = ffap_fields(body);
        if (ffap_ok(status, fields))
        {
            ffap_store_key(ffap_field(fields, 1), ffap_field(fields, 2));
            llOwnerSay("Set up complete.");
            llResetScript();
        }
        else if (ffap_error(status, fields) == "NETWORK")
        {
            llOwnerSay("FFAP did not answer (status " + (string)status + "). Touch to try again.");
        }
        else
        {
            llOwnerSay("Could not set up: " + ffap_field(fields, 2) + " Touch to try again.");
        }
    }
}
