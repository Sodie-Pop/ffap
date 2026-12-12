//==============================================================================
// FFAP Token Seller
//
// Sells frenzy tokens for L$. Pay it with right-click > Pay and the tokens are
// added to your FFAP account. Owned and placed by FFAP staff only: the L$ goes
// to its owner, and the server trusts it to say who paid.
//
// It needs its owner's permission to pay out, so it can hand back an amount
// that is not a whole number of tokens.
//==============================================================================

string  FFAP_KIND = "seller";
//#include "core.lsl"

integer PRICE = 100;            // L$ per token. The server refuses any other rate.
integer RETRY_SECONDS = 10;
integer MAX_RETRIES = 3;

integer gReady;                 // TRUE once debit permission is granted

// Payments waiting for the server, oldest first: [buyer, L$, reference, attempts, ...]
list    gQueue;
key     gReq = NULL_KEY;
integer gRetryAt;

show_status()
{
    if (gReady)
    {
        llSetPayPrice(PRICE, [PRICE, PRICE * 2, PRICE * 5, PRICE * 10]);
        llSetText("FFAP Frenzy Tokens\nL$" + (string)PRICE + " each\nRight-click and Pay", <1.0, 1.0, 1.0>, 1.0);
    }
    else
    {
        llSetPayPrice(PAY_HIDE, [PAY_HIDE, PAY_HIDE, PAY_HIDE, PAY_HIDE]);
        llSetText("FFAP Frenzy Tokens\nClosed", <1.0, 0.8, 0.2>, 1.0);
    }
}

// Reports the oldest waiting payment to the server.
send_next()
{
    if (gReq != NULL_KEY || gQueue == []) return;
    gReq = ffap_post("/v1/seller/credit",
        ffap_kv("buyer", llList2String(gQueue, 0)) + "&lindens=" + llList2String(gQueue, 1)
        + "&" + ffap_kv("ref", llList2String(gQueue, 2)));
}

default
{
    state_entry()
    {
        if (!ffap_load_key()) { state ffap_unenrolled; }
        gReady = FALSE;
        show_status();
        llRequestPermissions(llGetOwner(), PERMISSION_DEBIT);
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

    run_time_permissions(integer perm)
    {
        gReady = ((perm & PERMISSION_DEBIT) != 0);
        if (!gReady) llOwnerSay("This seller stays closed until you grant it permission to pay out. Reset the script to be asked again.");
        show_status();
    }

    money(key payer, integer amount)
    {
        if (!gReady || amount < PRICE || amount % PRICE != 0)
        {
            if (gReady) llGiveMoney(payer, amount);
            llRegionSayTo(payer, 0, "Tokens cost L$" + (string)PRICE + " each. Please pay a multiple of that. Your L$" + (string)amount + " has been returned.");
            return;
        }
        llRegionSayTo(payer, 0, "Thank you. Adding your tokens...");
        gQueue += [(string)payer, (string)amount, (string)llGenerateKey(), "0"];
        send_next();
    }

    timer()
    {
        llSetTimerEvent(0.0);
        gRetryAt = 0;
        send_next();
    }

    http_response(key request_id, integer status, list metadata, string body)
    {
        if (request_id != gReq) return;
        gReq = NULL_KEY;
        list fields = ffap_fields(body);
        key buyer = (key)llList2String(gQueue, 0);
        integer amount = (integer)llList2String(gQueue, 1);
        string ref = llList2String(gQueue, 2);
        integer attempts = (integer)llList2String(gQueue, 3);

        if (ffap_ok(status, fields))
        {
            llInstantMessage(buyer, "You bought " + ffap_field(fields, 1) + " FFAP frenzy token(s). You now have "
                + ffap_field(fields, 2) + ". Book a frenzy from My Account on your spawner.");
            gQueue = llDeleteSubList(gQueue, 0, 3);
            send_next();
            return;
        }

        string code = ffap_error(status, fields);
        if (ffap_key_rejected(code))
        {
            llGiveMoney(buyer, amount);
            llInstantMessage(buyer, "This token seller is out of service. Your L$" + (string)amount + " has been returned.");
            llOwnerSay("FFAP no longer accepts this seller (" + code + "). Touch it to set it up again.");
            ffap_forget_key();
            llResetScript();
        }

        if (code == "NETWORK" && attempts < MAX_RETRIES)
        {
            // Unknown whether the tokens were added. Ask again with the same reference.
            gQueue = llListReplaceList(gQueue, [(string)(attempts + 1)], 3, 3);
            gRetryAt = llGetUnixTime() + RETRY_SECONDS;
            llSetTimerEvent((float)RETRY_SECONDS);
            return;
        }

        if (code == "NETWORK")
        {
            // Still unknown, so the L$ is not returned automatically: the tokens may have been added.
            llInstantMessage(buyer, "FFAP could not confirm your token purchase. FFAP staff have been told and will sort it out. Reference: " + ref);
            llInstantMessage(llGetOwner(), "Token seller could not confirm a sale: " + llKey2Name(buyer) + " paid L$" + (string)amount + ", reference " + ref + ".");
        }
        else
        {
            // The server refused the sale, so nothing was added. Give the L$ back.
            llGiveMoney(buyer, amount);
            llInstantMessage(buyer, "Your token purchase did not go through (" + ffap_field(fields, 2) + "). Your L$" + (string)amount + " has been returned.");
        }
        gQueue = llDeleteSubList(gQueue, 0, 3);
        send_next();
    }
}

//#include "enroll_state.lsl"
