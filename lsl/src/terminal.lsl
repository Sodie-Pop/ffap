//==============================================================================
// FFAP Terminal
//
// The public face of FFAP in world. Anyone can touch it to apply, check their
// balance, open their account page, or get a code to set up their own spawner
// or vendor. Owned and placed by FFAP staff only: a terminal is trusted to say
// who is using it.
//==============================================================================

string  FFAP_KIND = "terminal";
//#include "core.lsl"

string  TITLE = "FFAP Office";
integer SESSION_SECONDS = 60;

key     gUser = NULL_KEY;          // avatar using the terminal now, or NULL_KEY
integer gBusyUntil;     // unix time the current user's turn ends
integer gChannel;
integer gListen;
key     gReq = NULL_KEY;
string  gReqKind;       // what gReq asked for: balance, register, link, code

release()
{
    if (gListen) llListenRemove(gListen);
    gListen = 0;
    gUser = NULL_KEY;
    gBusyUntil = 0;
    gReq = NULL_KEY;
    llSetTimerEvent(0.0);
}

tell(string message)
{
    if (gUser != NULL_KEY) llRegionSayTo(gUser, 0, message);
}

send(string kind, string path, string body)
{
    gReqKind = kind;
    gReq = ffap_post(path, body);
    gBusyUntil = llGetUnixTime() + SESSION_SECONDS;
    llSetTimerEvent((float)SESSION_SECONDS);
}

menu(string text, list buttons)
{
    if (gListen) llListenRemove(gListen);
    gChannel = -1000000 - (integer)llFrand(1000000000.0);
    gListen = llListen(gChannel, "", gUser, "");
    gBusyUntil = llGetUnixTime() + SESSION_SECONDS;
    llSetTimerEvent((float)SESSION_SECONDS);
    llDialog(gUser, text, buttons, gChannel);
}

default
{
    state_entry()
    {
        if (!ffap_load_key()) { state ffap_unenrolled; }
        release();
        llSetText(TITLE + "\nTouch to apply or check your balance", <1.0, 1.0, 1.0>, 1.0);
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
        if (gUser != NULL_KEY && who != gUser && llGetUnixTime() < gBusyUntil)
        {
            llRegionSayTo(who, 0, "This terminal is helping someone else. Try again in a moment.");
            return;
        }
        release();
        gUser = who;
        send("balance", "/v1/terminal/balance", ffap_kv("avatar", (string)who) + "&" + ffap_kv("name", llKey2Name(who)));
    }

    listen(integer channel, string name, key id, string message)
    {
        if (id != gUser) return;
        llListenRemove(gListen);
        gListen = 0;

        if (message == "Apply")
        {
            send("register", "/v1/terminal/register",
                ffap_kv("avatar", (string)gUser) + "&" + ffap_kv("name", llKey2Name(gUser)));
        }
        else if (message == "My Account")
        {
            send("link", "/v1/login-link", ffap_kv("avatar", (string)gUser));
        }
        else if (message == "Benefits")
        {
            send("claim", "/v1/terminal/claim", ffap_kv("avatar", (string)gUser));
        }
        else if (message == "Spawner Code")
        {
            send("code", "/v1/enroll-code", ffap_kv("avatar", (string)gUser) + "&kind=spawner");
        }
        else if (message == "Vendor Code")
        {
            send("code", "/v1/enroll-code", ffap_kv("avatar", (string)gUser) + "&kind=vendor");
        }
        else
        {
            release();
        }
    }

    timer()
    {
        release();
    }

    http_response(key request_id, integer status, list metadata, string body)
    {
        if (request_id != gReq) return;
        gReq = NULL_KEY;
        list fields = ffap_fields(body);

        if (!ffap_ok(status, fields))
        {
            string code = ffap_error(status, fields);
            if (ffap_key_rejected(code))
            {
                tell("This terminal is out of service.");
                ffap_forget_key();
                llResetScript();
            }
            if (code == "NETWORK") tell("FFAP is not answering right now. Please try again shortly.");
            else if (code == "DISABLED") tell("Your FFAP account is disabled. Please contact FFAP staff.");
            else tell("Sorry, that did not work: " + ffap_field(fields, 2));
            release();
            return;
        }

        if (gReqKind == "balance")
        {
            if (ffap_field(fields, 1) == "0")
            {
                menu("Welcome to the Fantastic Food Assistance Program.\n\nYou are not registered yet. Apply now to start collecting F$ cards.",
                    ["Apply", "Close"]);
            }
            else if (ffap_field(fields, 3) == "disabled")
            {
                tell("Your FFAP account is disabled. Please contact FFAP staff.");
                release();
            }
            else
            {
                menu("Your balance: " + ffap_field(fields, 2) + " F$\n\nBenefits claims your weekly F$.\nMy Account opens your statement on the web.\nSpawner Code and Vendor Code set up an FFAP object you own.",
                    ["Spawner Code", "Vendor Code", "Close", "Benefits", "My Account"]);
            }
        }
        else if (gReqKind == "register")
        {
            if (ffap_field(fields, 1) == "1")
                tell("Approved! Welcome to FFAP. Your starting balance is " + ffap_field(fields, 2) + " F$. Go find some cards.");
            else
                tell("You are already registered. Your balance is " + ffap_field(fields, 2) + " F$.");
            release();
        }
        else if (gReqKind == "claim")
        {
            // OK|claimed (1 or 0)|amount|balance|seconds until the next week
            if (ffap_field(fields, 1) == "1")
            {
                tell("Your weekly benefits of " + ffap_field(fields, 2) + " F$ have been added. Balance: " + ffap_field(fields, 3) + " F$");
            }
            else
            {
                integer wait = (integer)ffap_field(fields, 4);
                tell("You have already claimed this week's benefits. The next are ready in "
                    + (string)(wait / 86400) + " day(s) and " + (string)((wait % 86400) / 3600) + " hour(s).");
            }
            release();
        }
        else if (gReqKind == "link")
        {
            llLoadURL(gUser, "Open your FFAP account page. This link works once and lasts five minutes.", ffap_field(fields, 1));
            release();
        }
        else if (gReqKind == "code")
        {
            tell("Your setup code is " + ffap_field(fields, 1)
                + ". Touch your FFAP object and enter it within 15 minutes. It works once, and only for objects you own.");
            release();
        }
    }
}

//#include "enroll_state.lsl"
