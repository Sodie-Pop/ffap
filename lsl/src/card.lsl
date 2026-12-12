//==============================================================================
// FFAP Card
//
// Lives in a spawner's inventory as a tiny, invisible object named
// FFAP_Card_<value>. The spawner rezzes it with a one-time token; the card
// moves to its landing spot, shows itself, and trades the token for F$ when an
// avatar touches or walks into it.
//
// The card holds no secret and decides nothing: the server knows what the
// token is worth and pays it once.
//==============================================================================

//#include "api.lsl"

vector  FINAL_SCALE = ZERO_VECTOR;  // size once placed; ZERO_VECTOR keeps the size the card was built at
float   TOUCH_RANGE = 3.0;      // metres. Walking into the card always works.
integer MAX_RETRIES = 5;        // attempts when the server cannot be reached
integer RETRY_SECONDS = 30;

string  gToken;
integer gValue;
integer gChannel;       // spawner listens here for "DIED"
integer gHover;
integer gDieAt;         // unix time the card expires
integer gArmed;         // FALSE when rezzed by hand for editing

key     gCollector = NULL_KEY;
key     gReq = NULL_KEY;
integer gRetries;
integer gRetryAt;       // unix time of the next retry, 0 if none is waiting
integer gPhantom;

die()
{
    if (gChannel != 0) llRegionSay(gChannel, "DIED");
    llDie();
}

show(integer visible)
{
    llSetLinkAlpha(LINK_SET, (float)visible, ALL_SIDES);
    if (visible && gHover) llSetText((string)gValue + " F$", <1.0, 1.0, 1.0>, 1.0);
    else llSetText("", ZERO_VECTOR, 0.0);
}

solid()
{
    if (gPhantom)
    {
        llSetStatus(STATUS_PHANTOM, FALSE);
        gPhantom = FALSE;
    }
}

send()
{
    gReq = ffap_post_unsigned("/v1/card/collect",
        ffap_kv("token", gToken) + "&" + ffap_kv("avatar", (string)gCollector));
}

start_collect(key who, integer bumped)
{
    // One collector at a time: ignore everyone else while a request or retry is pending.
    if (!gArmed || gReq != NULL_KEY || gRetryAt != 0) return;
    gCollector = who;
    gRetries = 0;
    if (bumped)
    {
        // Let the avatar run through while the server answers.
        llSetStatus(STATUS_PHANTOM, TRUE);
        gPhantom = TRUE;
    }
    send();
}

default
{
    on_rez(integer start_param)
    {
        gArmed = FALSE;
        gReq = NULL_KEY;
        gCollector = NULL_KEY;
        gRetries = 0;
        gRetryAt = 0;
        gPhantom = FALSE;
        llSetTimerEvent(0.0);

        // Rezzed by hand (for building or editing): stay put and do nothing.
        if (start_param == 0) return;

        // Start string from the spawner: token|channel|spot|lifetime|spin seconds|hover
        list parts = llParseStringKeepNulls(llGetStartString(), ["|"], []);
        gToken = llList2String(parts, 0);
        gChannel = (integer)llList2String(parts, 1);
        vector spot = (vector)llList2String(parts, 2);
        integer lifetime = (integer)llList2String(parts, 3);
        float spin = (float)llList2String(parts, 4);
        gHover = (integer)llList2String(parts, 5);
        gValue = start_param;

        if (gToken == "" || lifetime <= 0)
        {
            die();
            return;
        }

        llSetObjectName("FFAP Card");
        llSetRegionPos(spot);
        if (llVecDist(llGetPos(), spot) > 2.0)
        {
            // Could not reach the landing spot (parcel full, no entry, and so on).
            die();
            return;
        }

        if (FINAL_SCALE != ZERO_VECTOR) llSetScale(FINAL_SCALE);
        if (spin > 0.0) llTargetOmega(<0.0, 0.0, 1.0>, TWO_PI / spin, 1.0);
        show(TRUE);

        gDieAt = llGetUnixTime() + lifetime;
        gArmed = TRUE;
        llSetTimerEvent(15.0);
    }

    touch_start(integer total_number)
    {
        key who = llDetectedKey(0);
        if (llVecDist(llDetectedPos(0), llGetPos()) > TOUCH_RANGE)
        {
            llRegionSayTo(who, 0, "Move closer to collect this card.");
            return;
        }
        start_collect(who, FALSE);
    }

    collision_start(integer total_number)
    {
        if (!(llDetectedType(0) & AGENT)) return;
        start_collect(llDetectedKey(0), TRUE);
    }

    timer()
    {
        integer now = llGetUnixTime();
        if (gRetryAt != 0 && now >= gRetryAt)
        {
            gRetryAt = 0;
            send();
            return;
        }
        // Do not expire in the middle of a collection.
        if (now >= gDieAt && gReq == NULL_KEY && gRetryAt == 0) die();
    }

    http_response(key request_id, integer status, list metadata, string body)
    {
        if (request_id != gReq) return;
        gReq = NULL_KEY;
        list fields = ffap_fields(body);

        if (ffap_ok(status, fields))
        {
            string won = "You collected a " + ffap_field(fields, 1) + " F$ card! Balance: " + ffap_field(fields, 2) + " F$";
            // After a retry the collector may have left the region, so use an IM.
            if (gRetries > 0) llInstantMessage(gCollector, won);
            else llRegionSayTo(gCollector, 0, won);
            die();
            return;
        }

        string code = ffap_error(status, fields);

        if (code == "GONE")
        {
            die();
            return;
        }

        if (code == "NETWORK")
        {
            // The server did not answer. Hide and keep trying for this collector.
            gRetries++;
            if (gRetries > MAX_RETRIES)
            {
                llInstantMessage(gCollector, "FFAP could not be reached, so this card was not collected. Please try another one later.");
                gRetries = 0;
                solid();
                show(TRUE);
                return;
            }
            if (gRetries == 1)
                llRegionSayTo(gCollector, 0, "FFAP is not answering right now. This card will keep trying for you and message you when it is collected.");
            show(FALSE);
            gRetryAt = llGetUnixTime() + RETRY_SECONDS;
            return;
        }

        // The collector cannot have this card. Leave it for someone else.
        if (code == "NOT_REGISTERED")
            llRegionSayTo(gCollector, 0, "You need to apply for the Fantastic Food Assistance Program to collect cards. Touch any FFAP terminal to apply.");
        else if (code == "DISABLED")
            llRegionSayTo(gCollector, 0, "Your FFAP account is disabled. Please contact FFAP staff.");
        gRetries = 0;
        solid();
        show(TRUE);
    }
}
