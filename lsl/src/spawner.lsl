//==============================================================================
// FFAP Spawner
//
// Stays where its owner puts it and keeps cards appearing inside the zones
// listed in its notecard. The server decides how many cards this spawner may
// have out and what each is worth; the spawner only finds a landing spot,
// asks for a card token, and rezzes the matching card object.
//
// Inventory: this script, the notecard FFAP_Spawner_Config, and one card
// object per value named FFAP_Card_1, FFAP_Card_5, FFAP_Card_10, FFAP_Card_25
// and FFAP_Card_50.
//==============================================================================

string  FFAP_KIND = "spawner";
//#include "core.lsl"

string  CONFIG = "FFAP_Spawner_Config";

// --- Settings from the notecard ----------------------------------------------
integer gMaxCards = 15;         // MaxCards: the most cards the owner wants out at once
float   gRezHeight = 0.5;       // RezHeightOffset: how far above the surface a card sits
float   gRayAbove = 0.25;       // RayStartAbove: how far above a zone the search starts
float   gSpinSeconds = 5.0;     // SpinTime: seconds per turn, 0 for no spin
integer gHover = TRUE;          // HoverText: On or Off
list    gZonePos;               // centre of each zone
list    gZoneSize;              // full size of each zone
list    gZoneWeight;            // relative chance of each zone

integer gLine;
key     gQuery = NULL_KEY;
integer gLoaded;

// --- State -------------------------------------------------------------------
integer gActive;                // spawning on or off (remembered across resets)
integer gGroupAccess;           // TRUE lets group members use the menu
integer gCap;                   // cards the server allows this spawner right now
integer gInterval = 10;         // seconds between cards, set by the server
integer gHeartbeatEvery = 120;
integer gCardTtl = 600;
integer gNextHeartbeat;
integer gNextSpawn;
list    gLive;                  // keys of this spawner's cards that are still out
integer gChannel;               // cards say "DIED" here when they go
vector  gSpot;                  // landing spot waiting for a card

key     gHbReq = NULL_KEY;
key     gMintReq = NULL_KEY;
key     gLinkReq = NULL_KEY;

integer gMenuChannel;
integer gMenuListen;
key     gMenuUser = NULL_KEY;

integer is_on(string value)
{
    value = llToLower(value);
    return (value == "on" || value == "yes" || value == "true" || value == "1");
}

read_config_line(string data)
{
    string line = llStringTrim(data, STRING_TRIM);
    if (line == "" || llGetSubString(line, 0, 0) == "#") return;
    integer eq = llSubStringIndex(line, "=");
    if (eq < 1) return;
    string name = llStringTrim(llGetSubString(line, 0, eq - 1), STRING_TRIM);
    string value = llStringTrim(llGetSubString(line, eq + 1, -1), STRING_TRIM);

    if (name == "MaxCards") gMaxCards = (integer)value;
    else if (name == "RezHeightOffset") gRezHeight = (float)value;
    else if (name == "RayStartAbove") gRayAbove = (float)value;
    else if (name == "SpinTime") gSpinSeconds = (float)value;
    else if (name == "HoverText") gHover = is_on(value);
    else if (name == "Zone_Pos" || name == "ZonePos")
    {
        gZonePos += [(vector)value];
        gZoneSize += [ZERO_VECTOR];
        gZoneWeight += [1.0];
    }
    else if ((name == "Zone_Size" || name == "ZoneSize") && gZonePos != [])
    {
        gZoneSize = llListReplaceList(gZoneSize, [(vector)value], -1, -1);
    }
    else if (name == "Zone_Weight" && gZonePos != [])
    {
        gZoneWeight = llListReplaceList(gZoneWeight, [(float)value], -1, -1);
    }
}

// Picks a zone by weight. Returns its index, or -1 if there are none.
integer pick_zone()
{
    integer n = llGetListLength(gZonePos);
    if (n == 0) return -1;
    float total = 0.0;
    integer i;
    for (i = 0; i < n; i++)
    {
        float w = llList2Float(gZoneWeight, i);
        if (w > 0.0) total += w;
    }
    if (total <= 0.0) return (integer)llFrand((float)n);
    float roll = llFrand(total);
    for (i = 0; i < n; i++)
    {
        float w = llList2Float(gZoneWeight, i);
        if (w > 0.0)
        {
            if (roll < w) return i;
            roll -= w;
        }
    }
    return n - 1;
}

// Looks for a surface inside a zone by casting a ray down from its top.
// On success stores the spot in gSpot and returns TRUE.
integer find_spot()
{
    integer z = pick_zone();
    if (z < 0) return FALSE;
    vector centre = llList2Vector(gZonePos, z);
    vector size = llList2Vector(gZoneSize, z);

    vector start = centre + <llFrand(size.x) - size.x * 0.5, llFrand(size.y) - size.y * 0.5, size.z * 0.5 + gRayAbove>;
    vector end = start - <0.0, 0.0, size.z + gRayAbove + 4.0>;
    list hit = llCastRay(start, end,
        [RC_REJECT_TYPES, RC_REJECT_AGENTS | RC_REJECT_PHYSICAL, RC_MAX_HITS, 1, RC_DATA_FLAGS, RC_GET_NORMAL]);
    if (llList2Integer(hit, -1) < 1) return FALSE;

    gSpot = llList2Vector(hit, 1) + llList2Vector(hit, 2) * gRezHeight;
    return TRUE;
}

// Drops cards that are no longer in the region (deleted by hand, returned, and so on).
forget_missing_cards()
{
    integer i = llGetListLength(gLive);
    while (i--)
    {
        if (llGetObjectDetails(llList2Key(gLive, i), [OBJECT_POS]) == [])
            gLive = llDeleteSubList(gLive, i, i);
    }
}

heartbeat()
{
    vector pos = llGetPos();
    list parcel = llGetParcelDetails(pos, [PARCEL_DETAILS_ID, PARCEL_DETAILS_NAME, PARCEL_DETAILS_OWNER, PARCEL_DETAILS_AREA]);
    gNextHeartbeat = llGetUnixTime() + gHeartbeatEvery;
    gHbReq = ffap_post("/v1/spawner/heartbeat",
        ffap_kv("parcel_id", llList2String(parcel, 0))
        + "&" + ffap_kv("parcel_name", llGetSubString(llList2String(parcel, 1), 0, 63))
        + "&" + ffap_kv("parcel_owner", llList2String(parcel, 2))
        + "&area=" + (string)llList2Integer(parcel, 3)
        + "&z=" + (string)llRound(pos.z)
        + "&declared=" + (string)gMaxCards);
}

// Asks the server for one card, if there is room and a place to put it.
request_card()
{
    if (!gActive || !gLoaded || gMintReq != NULL_KEY) return;
    if (llGetListLength(gLive) >= gCap) return;
    if (!find_spot()) return;
    gMintReq = ffap_post("/v1/spawner/mint", "count=1");
}

rez_card(string token, integer value)
{
    string name = "FFAP_Card_" + (string)value;
    if (llGetInventoryType(name) != INVENTORY_OBJECT)
    {
        llOwnerSay("Missing card object \"" + name + "\" in this spawner. That card was skipped.");
        return;
    }
    key card = llRezObjectWithParams(name,
        [REZ_POS, llGetPos() + <0.0, 0.0, 1.0>, FALSE, FALSE,
         REZ_PARAM, value,
         REZ_PARAM_STRING, token + "|" + (string)gChannel + "|" + (string)gSpot + "|" + (string)gCardTtl
             + "|" + (string)gSpinSeconds + "|" + (string)gHover]);
    if (card) gLive += [card];
}

integer may_use(key who)
{
    if (who == llGetOwner()) return TRUE;
    return (gGroupAccess && llSameGroup(who));
}

show_status()
{
    string text = "FFAP Spawner\n";
    if (!gLoaded) text += "Reading settings...";
    else if (gZonePos == []) text += "No zones in " + CONFIG;
    else if (gActive) text += "On: " + (string)llGetListLength(gLive) + " / " + (string)gCap + " cards";
    else text += "Off";
    llSetText(text, <1.0, 1.0, 1.0>, 1.0);
}

show_menu(key who)
{
    if (gMenuListen) llListenRemove(gMenuListen);
    gMenuUser = who;
    gMenuChannel = -1000000 - (integer)llFrand(1000000000.0);
    gMenuListen = llListen(gMenuChannel, "", who, "");

    string power = "Turn On";
    if (gActive) power = "Turn Off";
    string access = "owner only";
    if (gGroupAccess) access = "owner and group";

    list buttons = [power, "Close"];
    if (who == llGetOwner()) buttons = [power, "Reload", "Close", "My Account", "Access"];

    llDialog(who,
        "FFAP Spawner\nCards out: " + (string)llGetListLength(gLive) + " of " + (string)gCap
        + " allowed (you asked for " + (string)gMaxCards + ")\nZones: " + (string)llGetListLength(gZonePos)
        + "\nMenu access: " + access,
        buttons, gMenuChannel);
}

default
{
    state_entry()
    {
        if (!ffap_load_key()) { state ffap_unenrolled; }

        gActive = (llLinksetDataRead("ffap.on") == "1");
        gGroupAccess = (llLinksetDataRead("ffap.group") == "1");
        gChannel = -1 - (integer)("0x" + llGetSubString((string)llGetKey(), 0, 6));
        llListen(gChannel, "", NULL_KEY, "DIED");

        gLoaded = FALSE;
        show_status();
        if (llGetInventoryType(CONFIG) == INVENTORY_NOTECARD)
        {
            gLine = 0;
            gQuery = llGetNotecardLine(CONFIG, gLine);
        }
        else
        {
            llOwnerSay("Add a notecard named " + CONFIG + " with your zones, then touch me and choose Reload.");
            gLoaded = TRUE;
            show_status();
        }
        heartbeat();
        llSetTimerEvent((float)gInterval);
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
        if (change & CHANGED_REGION_START) heartbeat();
    }

    dataserver(key query_id, string data)
    {
        if (query_id != gQuery) return;
        if (data == EOF)
        {
            gLoaded = TRUE;
            llOwnerSay("Settings loaded: " + (string)llGetListLength(gZonePos) + " zone(s), up to " + (string)gMaxCards + " cards.");
            show_status();
            heartbeat();
            return;
        }
        read_config_line(data);
        gQuery = llGetNotecardLine(CONFIG, ++gLine);
    }

    timer()
    {
        integer now = llGetUnixTime();
        if (now >= gNextHeartbeat) heartbeat();
        if (gActive && now >= gNextSpawn)
        {
            gNextSpawn = now + gInterval;
            request_card();
        }
    }

    touch_start(integer total_number)
    {
        key who = llDetectedKey(0);
        if (may_use(who)) show_menu(who);
    }

    listen(integer channel, string name, key id, string message)
    {
        if (channel == gChannel)
        {
            // Only cards this spawner rezzed count; the sender's key is the proof.
            integer at = llListFindList(gLive, [id]);
            if (at != -1)
            {
                gLive = llDeleteSubList(gLive, at, at);
                show_status();
            }
            return;
        }

        if (channel != gMenuChannel || id != gMenuUser) return;
        llListenRemove(gMenuListen);
        gMenuListen = 0;

        if (message == "Turn On" || message == "Turn Off")
        {
            gActive = (message == "Turn On");
            llLinksetDataWrite("ffap.on", (string)gActive);
            gNextSpawn = 0;
            show_status();
            return;
        }
        if (id != llGetOwner()) return;

        if (message == "Reload")
        {
            llResetScript();
        }
        else if (message == "Access")
        {
            gGroupAccess = !gGroupAccess;
            llLinksetDataWrite("ffap.group", (string)gGroupAccess);
            show_menu(id);
        }
        else if (message == "My Account")
        {
            gLinkReq = ffap_post("/v1/login-link", ffap_kv("avatar", (string)llGetOwner()));
        }
    }

    http_response(key request_id, integer status, list metadata, string body)
    {
        if (request_id != gHbReq && request_id != gMintReq && request_id != gLinkReq) return;
        list fields = ffap_fields(body);
        string code = "";
        if (!ffap_ok(status, fields))
        {
            code = ffap_error(status, fields);
            if (ffap_key_rejected(code))
            {
                llOwnerSay("FFAP no longer accepts this spawner (" + code + "). Touch it to set it up again.");
                ffap_forget_key();
                llResetScript();
            }
        }

        if (request_id == gHbReq)
        {
            gHbReq = NULL_KEY;
            if (code != "") return;     // try again at the next heartbeat
            // OK|cap|live cards|seconds between cards|seconds until next heartbeat
            gCap = (integer)ffap_field(fields, 1);
            gInterval = (integer)ffap_field(fields, 3);
            if (gInterval < 2) gInterval = 2;
            gHeartbeatEvery = (integer)ffap_field(fields, 4);
            if (gHeartbeatEvery < 30) gHeartbeatEvery = 30;
            gNextHeartbeat = llGetUnixTime() + gHeartbeatEvery;
            llSetTimerEvent((float)gInterval);
            forget_missing_cards();
            show_status();
        }
        else if (request_id == gMintReq)
        {
            gMintReq = NULL_KEY;
            if (code == "NO_HEARTBEAT") heartbeat();
            if (code != "") return;
            // OK|card lifetime|token:value|token:value...  (no cards is a normal answer)
            gCardTtl = (integer)ffap_field(fields, 1);
            integer i;
            integer n = llGetListLength(fields);
            for (i = 2; i < n; i++)
            {
                string card = ffap_field(fields, i);
                integer colon = llSubStringIndex(card, ":");
                if (colon > 0)
                    rez_card(llGetSubString(card, 0, colon - 1), (integer)llGetSubString(card, colon + 1, -1));
            }
            show_status();
        }
        else
        {
            gLinkReq = NULL_KEY;
            if (code == "")
                llLoadURL(llGetOwner(), "Open your FFAP account page. This link works once and lasts five minutes.", ffap_field(fields, 1));
            else
                llOwnerSay("Could not get an account link right now. Please try again shortly.");
        }
    }
}

//#include "enroll_state.lsl"
