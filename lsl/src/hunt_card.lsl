//==============================================================================
// FFAP Hunt Card
//
// A card that stays where you put it, for hunts and events. Each avatar can
// collect it once. FFAP staff set what it pays, and until when, on the web.
//
// Set it up with a "huntcard" code from FFAP staff.
//==============================================================================

string  FFAP_KIND = "huntcard";
//#include "core.lsl"

float   TOUCH_RANGE = 5.0;      // metres

// One request at a time; others who touch meanwhile wait their turn.
list    gWaiting;               // avatar keys, oldest first
key     gReq = NULL_KEY;

send_next()
{
    if (gReq != NULL_KEY || gWaiting == []) return;
    gReq = ffap_post("/v1/hunt/collect", ffap_kv("avatar", llList2String(gWaiting, 0)));
}

default
{
    state_entry()
    {
        if (!ffap_load_key()) { state ffap_unenrolled; }
        gWaiting = [];
        gReq = NULL_KEY;
        llSetText("", ZERO_VECTOR, 0.0);
    }

    on_rez(integer start_param)
    {
        llResetScript();
    }

    changed(integer change)
    {
        if (change & CHANGED_OWNER)
        {
            ffap_forget_key();
            llResetScript();
        }
    }

    touch_start(integer total_number)
    {
        key who = llDetectedKey(0);
        if (llVecDist(llDetectedPos(0), llGetPos()) > TOUCH_RANGE)
        {
            llRegionSayTo(who, 0, "Move closer to collect this card.");
            return;
        }
        if (llListFindList(gWaiting, [(string)who]) != -1) return;
        if (llGetListLength(gWaiting) >= 20)
        {
            llRegionSayTo(who, 0, "This card is busy. Try again in a moment.");
            return;
        }
        gWaiting += [(string)who];
        send_next();
    }

    http_response(key request_id, integer status, list metadata, string body)
    {
        if (request_id != gReq) return;
        gReq = NULL_KEY;
        key who = (key)llList2String(gWaiting, 0);
        gWaiting = llDeleteSubList(gWaiting, 0, 0);
        list fields = ffap_fields(body);

        if (ffap_ok(status, fields))
        {
            llRegionSayTo(who, 0, "You collected " + ffap_field(fields, 1) + " F$! Balance: " + ffap_field(fields, 2) + " F$");
        }
        else
        {
            string code = ffap_error(status, fields);
            if (ffap_key_rejected(code))
            {
                llOwnerSay("FFAP no longer accepts this card (" + code + "). Touch it to set it up again.");
                ffap_forget_key();
                llResetScript();
            }
            if (code == "ALREADY_COLLECTED") llRegionSayTo(who, 0, "You have already collected this card.");
            else if (code == "NOT_ACTIVE") llRegionSayTo(who, 0, "This card is not giving out F$ right now.");
            else if (code == "NOT_REGISTERED") llRegionSayTo(who, 0, "You need to apply for the Fantastic Food Assistance Program to collect cards. Touch any FFAP terminal to apply.");
            else if (code == "DISABLED") llRegionSayTo(who, 0, "Your FFAP account is disabled. Please contact FFAP staff.");
            else llRegionSayTo(who, 0, "FFAP is not answering right now. Please try again shortly.");
        }
        send_next();
    }
}

//#include "enroll_state.lsl"
