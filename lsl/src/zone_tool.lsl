//==============================================================================
// FFAP Zone Tool
//
// Marks out where cards may appear. Rez one box per zone, stretch and move
// each to cover the area you want, then touch any of them and choose
// Get Zones. It prints the lines to paste into FFAP_Spawner_Config.
//
// A zone is the box's position and size. Do not rotate the boxes: rotation is
// ignored. Talks to no server and holds no secret.
//==============================================================================

integer CHANNEL = -472391;      // zone tools of one owner find each other here
float   COLLECT_SECONDS = 3.0;

integer gMenuChannel;
integer gMenuListen;
string  gStep;                  // menu or confirm

integer gCollecting;
list    gZones;                 // [position, size, position, size, ...]

close_menu()
{
    if (gMenuListen) llListenRemove(gMenuListen);
    gMenuListen = 0;
}

open_menu(string step, string text, list buttons)
{
    close_menu();
    gStep = step;
    gMenuChannel = -1000000 - (integer)llFrand(1000000000.0);
    gMenuListen = llListen(gMenuChannel, "", llGetOwner(), "");
    llDialog(llGetOwner(), text, buttons, gMenuChannel);
}

// Prints one block of notecard lines per zone. Weight is each zone's share of the floor area.
print_zones()
{
    integer n = llGetListLength(gZones) / 2;
    float total = 0.0;
    integer i;
    for (i = 0; i < n; i++)
    {
        vector size = llList2Vector(gZones, i * 2 + 1);
        total += size.x * size.y;
    }

    llOwnerSay("Found " + (string)n + " zone(s). Paste these lines into FFAP_Spawner_Config, replacing any Zone lines already there:");
    for (i = 0; i < n; i++)
    {
        vector pos = llList2Vector(gZones, i * 2);
        vector size = llList2Vector(gZones, i * 2 + 1);
        integer weight = 1;
        if (total > 0.0) weight = llRound(size.x * size.y / total * 100.0);
        if (weight < 1) weight = 1;
        llOwnerSay("\nZone_Pos = " + (string)pos + "\nZone_Size = " + (string)size + "\nZone_Weight = " + (string)weight);
    }
}

default
{
    state_entry()
    {
        llListen(CHANNEL, "", NULL_KEY, "");
        llSetText("FFAP zone\nTouch for the menu", <0.6, 1.0, 0.6>, 1.0);
    }

    on_rez(integer start_param)
    {
        llResetScript();
    }

    touch_start(integer total_number)
    {
        if (llDetectedKey(0) != llGetOwner()) return;
        open_menu("menu", "FFAP Zone Tool\n\nGet Zones lists every zone box you own in this region.\nDelete All removes them all.",
            ["Get Zones", "Delete All", "Close"]);
    }

    listen(integer channel, string name, key id, string message)
    {
        if (channel == CHANNEL)
        {
            // Only zone tools with the same owner count. The owner comes from the simulator, not from the message.
            if (llGetOwnerKey(id) != llGetOwner()) return;

            if (message == "REQUEST")
            {
                llRegionSayTo(id, CHANNEL, "ZONE|" + (string)llGetPos() + "|" + (string)llGetScale());
            }
            else if (message == "DELETE")
            {
                llDie();
            }
            else if (gCollecting && llGetSubString(message, 0, 4) == "ZONE|")
            {
                list parts = llParseString2List(message, ["|"], []);
                gZones += [(vector)llList2String(parts, 1), (vector)llList2String(parts, 2)];
            }
            return;
        }

        if (channel != gMenuChannel || id != llGetOwner()) return;
        close_menu();

        if (gStep == "menu" && message == "Get Zones")
        {
            // Start with this box, then hear from the others.
            gZones = [llGetPos(), llGetScale()];
            gCollecting = TRUE;
            llRegionSay(CHANNEL, "REQUEST");
            llSetTimerEvent(COLLECT_SECONDS);
            llOwnerSay("Looking for your zone boxes...");
        }
        else if (gStep == "menu" && message == "Delete All")
        {
            open_menu("confirm", "Delete every FFAP zone box you own in this region?\nThis cannot be undone.", ["Delete", "Cancel"]);
        }
        else if (gStep == "confirm" && message == "Delete")
        {
            llRegionSay(CHANNEL, "DELETE");
            llDie();
        }
    }

    timer()
    {
        llSetTimerEvent(0.0);
        gCollecting = FALSE;
        print_zones();
        gZones = [];
    }
}
