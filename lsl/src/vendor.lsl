//==============================================================================
// FFAP Vendor
//
// Sells the items in its inventory for F$. One script, three modes, chosen in
// the notecard FFAP_Vendor_Config:
//   single  one item; may also take L$ by right-click > Pay
//   multi   a menu of up to 12 items
//   gacha   pay per pull, the server picks a random prize
//
// The server sets every price from the catalog this vendor sends it. The
// vendor never tells the server what to charge.
//==============================================================================

string  FFAP_KIND = "vendor";
//#include "core.lsl"

string  CONFIG = "FFAP_Vendor_Config";
integer SESSION_SECONDS = 60;
integer RETRY_SECONDS = 10;
integer MAX_RETRIES = 3;

// --- Settings from the notecard ----------------------------------------------
string  gName = "FFAP Vendor";
string  gMode = "single";       // single, multi or gacha
integer gGachaPrice;
integer gHover = TRUE;
string  gInfoCard;              // notecard handed out by the Info button
string  gOfficeUrl;             // where to send people who are not registered

// One entry per product; slot n is index n - 1.
list    gPrices;
list    gLindenPrices;
list    gWeights;
list    gObjects;
list    gDisplays;

integer gLine;
key     gQuery = NULL_KEY;
key     gConfigKey = NULL_KEY;             // asset key of the notecard, to notice edits
integer gLoaded;
integer gSynced;
string  gStatus;                // merchant status from the server: approved, pending, blocked
integer gDebitOk;               // owner granted debit, so L$ can be refunded

// --- One customer at a time ----------------------------------------------------
key     gUser = NULL_KEY;
integer gBusyUntil;
integer gChannel;
integer gListen;
string  gStep;                  // which menu is open: owner, shop, confirm
integer gSlot;
string  gRef;                   // identifies one purchase attempt, so a retry is not charged twice
integer gRetries;
integer gRetryAt;

key     gReq = NULL_KEY;
string  gReqKind;               // purchase or refund
key     gSyncReq = NULL_KEY;
key     gLinkReq = NULL_KEY;

string clean(string text)
{
    // "|" separates catalog fields, so it cannot appear inside one.
    return llStringTrim(llDumpList2String(llParseStringKeepNulls(text, ["|"], []), " "), STRING_TRIM);
}

integer is_on(string value)
{
    value = llToLower(value);
    return (value == "on" || value == "yes" || value == "true" || value == "1");
}

add_product(integer price, integer lindenPrice, integer weight, string object, string display)
{
    if (object == "") return;
    if (display == "") display = object;
    gPrices += [price];
    gLindenPrices += [lindenPrice];
    gWeights += [weight];
    gObjects += [object];
    gDisplays += [display];
}

read_config_line(string data)
{
    string line = llStringTrim(data, STRING_TRIM);
    if (line == "" || llGetSubString(line, 0, 0) == "#") return;
    integer eq = llSubStringIndex(line, "=");
    if (eq < 1) return;
    string name = llStringTrim(llGetSubString(line, 0, eq - 1), STRING_TRIM);
    string value = llStringTrim(llGetSubString(line, eq + 1, -1), STRING_TRIM);

    if (name == "Name") gName = llGetSubString(clean(value), 0, 62);
    else if (name == "Mode") gMode = llToLower(value);
    else if (name == "Price") gGachaPrice = (integer)value;
    else if (name == "HoverText") gHover = is_on(value);
    else if (name == "Info") gInfoCard = value;
    else if (name == "OfficeSLURL") gOfficeUrl = value;
    else if (name == "Product")
    {
        // Product = F$ price | object name | display name | L$ price
        list parts = llParseStringKeepNulls(value, ["|"], []);
        add_product((integer)llList2String(parts, 0), (integer)llList2String(parts, 3), 1,
            llStringTrim(llList2String(parts, 1), STRING_TRIM), llStringTrim(llList2String(parts, 2), STRING_TRIM));
    }
    else if (name == "Prize")
    {
        // Prize = weight | object name | display name
        list parts = llParseStringKeepNulls(value, ["|"], []);
        integer weight = (integer)llList2String(parts, 0);
        if (weight < 1) weight = 1;
        add_product(0, 0, weight,
            llStringTrim(llList2String(parts, 1), STRING_TRIM), llStringTrim(llList2String(parts, 2), STRING_TRIM));
    }
}

// The L$ price, or 0 if this vendor does not take L$.
integer linden_price()
{
    if (gMode != "single" || !gDebitOk) return 0;
    return llList2Integer(gLindenPrices, 0);
}

show_status()
{
    integer lindens = linden_price();
    if (lindens > 0) llSetPayPrice(PAY_HIDE, [lindens, PAY_HIDE, PAY_HIDE, PAY_HIDE]);
    else llSetPayPrice(PAY_HIDE, [PAY_HIDE, PAY_HIDE, PAY_HIDE, PAY_HIDE]);

    if (!gHover)
    {
        llSetText("", ZERO_VECTOR, 0.0);
        return;
    }
    string text = gName;
    if (!gLoaded) text += "\nReading settings...";
    else if (gObjects == []) text += "\nNothing for sale yet";
    else if (gMode == "single")
    {
        text += "\n" + llList2String(gDisplays, 0) + "\n" + (string)llList2Integer(gPrices, 0) + " F$";
        if (lindens > 0) text += " or L$" + (string)lindens;
    }
    else if (gMode == "gacha") text += "\n" + (string)gGachaPrice + " F$ per pull";
    else text += "\nTouch to browse";

    if (gStatus == "pending") text += "\n(waiting for FFAP approval)";
    else if (gStatus == "blocked") text += "\n(not available)";
    llSetText(text, <1.0, 1.0, 1.0>, 1.0);
}

// Sends the catalog to the server. Prices there are what customers are charged.
sync()
{
    integer n = llGetListLength(gObjects);
    if (n == 0) return;
    string body = ffap_kv("name", gName) + "&" + ffap_kv("mode", gMode) + "&count=" + (string)n;
    if (gMode == "gacha") body += "&price=" + (string)gGachaPrice;
    integer i;
    for (i = 0; i < n; i++)
    {
        body += "&" + ffap_kv("p" + (string)(i + 1),
            (string)llList2Integer(gPrices, i) + "|" + (string)llList2Integer(gLindenPrices, i) + "|"
            + (string)llList2Integer(gWeights, i) + "|" + clean(llList2String(gObjects, i)) + "|" + clean(llList2String(gDisplays, i)));
    }
    gSyncReq = ffap_post("/v1/vendor/sync", body);
}

release()
{
    if (gListen) llListenRemove(gListen);
    gListen = 0;
    gUser = NULL_KEY;
    gBusyUntil = 0;
    gReq = NULL_KEY;
    gRetryAt = 0;
    gRetries = 0;
    llSetTimerEvent(0.0);
}

tell(string message)
{
    if (gUser != NULL_KEY) llRegionSayTo(gUser, 0, message);
}

menu(string step, string text, list buttons)
{
    if (gListen) llListenRemove(gListen);
    gStep = step;
    gChannel = -1000000 - (integer)llFrand(1000000000.0);
    gListen = llListen(gChannel, "", gUser, "");
    gBusyUntil = llGetUnixTime() + SESSION_SECONDS;
    llSetTimerEvent((float)SESSION_SECONDS);
    llDialog(gUser, text, buttons, gChannel);
}

// Shows what is for sale to the current customer.
show_shop()
{
    if (gMode == "gacha")
    {
        gSlot = 0;
        menu("confirm", gName + "\n\nOne pull costs " + (string)gGachaPrice + " F$ and gives you one random prize.", ["Pull", "Close"]);
    }
    else if (gMode == "multi")
    {
        string text = gName + "\n";
        list buttons;
        integer n = llGetListLength(gObjects);
        integer i;
        for (i = 0; i < n; i++)
        {
            text += "\n" + (string)(i + 1) + ". " + llGetSubString(llList2String(gDisplays, i), 0, 23)
                + " - " + (string)llList2Integer(gPrices, i) + " F$";
            buttons += [(string)(i + 1)];
        }
        menu("shop", llGetSubString(text, 0, 500), buttons);
    }
    else
    {
        gSlot = 1;
        list buttons = ["Buy", "Close"];
        if (gInfoCard != "") buttons += ["Info"];
        string text = gName + "\n\n" + llList2String(gDisplays, 0) + "\nPrice: " + (string)llList2Integer(gPrices, 0) + " F$";
        if (linden_price() > 0) text += "\n\nTo pay L$" + (string)linden_price() + " instead, right-click me and choose Pay.";
        menu("confirm", text, buttons);
    }
}

// Asks the server to charge the customer. Sending the same gRef again is safe.
send_purchase()
{
    string body = ffap_kv("buyer", (string)gUser) + "&" + ffap_kv("ref", gRef);
    if (gMode != "gacha") body += "&slot=" + (string)gSlot;
    gReqKind = "purchase";
    gReq = ffap_post("/v1/vendor/purchase", body);
    gBusyUntil = llGetUnixTime() + SESSION_SECONDS;
    llSetTimerEvent((float)SESSION_SECONDS);
}

start_purchase()
{
    if (gMode != "gacha" && llGetInventoryType(llList2String(gObjects, gSlot - 1)) == INVENTORY_NONE)
    {
        tell("Sorry, that item is out of stock. You have not been charged.");
        llInstantMessage(llGetOwner(), "Your FFAP vendor \"" + gName + "\" is missing the item \"" + llList2String(gObjects, gSlot - 1) + "\".");
        release();
        return;
    }
    gRef = (string)llGenerateKey();
    gRetries = 0;
    send_purchase();
}

default
{
    state_entry()
    {
        if (!ffap_load_key()) { state ffap_unenrolled; }
        release();
        gLoaded = FALSE;
        gSynced = FALSE;
        gDebitOk = FALSE;
        show_status();
        if (llGetInventoryType(CONFIG) == INVENTORY_NOTECARD)
        {
            gConfigKey = llGetInventoryKey(CONFIG);
            gLine = 0;
            gQuery = llGetNotecardLine(CONFIG, gLine);
        }
        else
        {
            llOwnerSay("Add a notecard named " + CONFIG + " describing what this vendor sells.");
        }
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
        // Reload when the notecard is added or edited, not for every item dropped in.
        if (change & CHANGED_INVENTORY)
        {
            if (llGetInventoryKey(CONFIG) != gConfigKey) llResetScript();
        }
    }

    dataserver(key query_id, string data)
    {
        if (query_id != gQuery) return;
        if (data != EOF)
        {
            read_config_line(data);
            gQuery = llGetNotecardLine(CONFIG, ++gLine);
            return;
        }
        gLoaded = TRUE;
        if (gMode != "single" && gMode != "multi" && gMode != "gacha")
        {
            llOwnerSay("Mode must be single, multi or gacha. Using single.");
            gMode = "single";
        }
        if (gObjects == []) llOwnerSay("No Product or Prize lines found in " + CONFIG + ".");
        // L$ refunds need the owner's permission to pay out. Without it the vendor takes F$ only.
        if (gMode == "single" && llList2Integer(gLindenPrices, 0) > 0)
            llRequestPermissions(llGetOwner(), PERMISSION_DEBIT);
        show_status();
        sync();
    }

    run_time_permissions(integer perm)
    {
        gDebitOk = ((perm & PERMISSION_DEBIT) != 0);
        if (!gDebitOk) llOwnerSay("Without debit permission this vendor cannot refund L$, so it will take F$ only.");
        show_status();
    }

    touch_start(integer total_number)
    {
        key who = llDetectedKey(0);
        if (gUser != NULL_KEY && who != gUser && llGetUnixTime() < gBusyUntil)
        {
            llRegionSayTo(who, 0, "This vendor is serving someone else. Try again in a moment.");
            return;
        }
        if (gReq != NULL_KEY || gRetryAt != 0) return;     // a purchase is being settled
        release();
        gUser = who;

        if (who == llGetOwner())
        {
            menu("owner", gName + "\nOwner menu", ["Shop", "Resync", "Close", "My Account"]);
            return;
        }
        if (!gSynced || gObjects == [])
        {
            tell("This vendor is not ready yet. Please try again shortly.");
            release();
            return;
        }
        show_shop();
    }

    listen(integer channel, string name, key id, string message)
    {
        if (id != gUser) return;
        llListenRemove(gListen);
        gListen = 0;

        if (gStep == "owner")
        {
            if (message == "Shop" && gObjects != []) show_shop();
            else if (message == "Resync") llResetScript();
            else if (message == "My Account")
            {
                gLinkReq = ffap_post("/v1/login-link", ffap_kv("avatar", (string)llGetOwner()));
                release();
            }
            else release();
        }
        else if (gStep == "shop")
        {
            integer slot = (integer)message;
            if (slot < 1 || slot > llGetListLength(gObjects))
            {
                release();
                return;
            }
            gSlot = slot;
            menu("confirm", "Buy " + llList2String(gDisplays, slot - 1) + " for " + (string)llList2Integer(gPrices, slot - 1) + " F$?",
                ["Buy", "Close"]);
        }
        else if (gStep == "confirm")
        {
            if (message == "Buy" || message == "Pull") start_purchase();
            else if (message == "Info" && llGetInventoryType(gInfoCard) == INVENTORY_NOTECARD)
            {
                llGiveInventory(gUser, gInfoCard);
                release();
            }
            else release();
        }
    }

    timer()
    {
        if (gRetryAt != 0)
        {
            // The server did not answer a purchase. Ask again with the same reference.
            gRetryAt = 0;
            send_purchase();
            return;
        }
        release();
    }

    // A customer paid L$ with right-click > Pay.
    money(key payer, integer amount)
    {
        integer price = linden_price();
        string object = llList2String(gObjects, 0);
        if (price == 0 || amount != price || llGetInventoryType(object) == INVENTORY_NONE)
        {
            if (gDebitOk) llGiveMoney(payer, amount);
            if (price != 0 && amount == price)
            {
                llRegionSayTo(payer, 0, "Sorry, that item is out of stock. Your L$" + (string)amount + " has been returned.");
                llInstantMessage(llGetOwner(), "Your FFAP vendor \"" + gName + "\" is missing the item \"" + object + "\".");
            }
            else
            {
                llRegionSayTo(payer, 0, "That is not the price of this item. Your L$" + (string)amount + " has been returned.");
            }
            return;
        }
        llGiveInventory(payer, object);
        llRegionSayTo(payer, 0, "Thank you! Enjoy your " + llList2String(gDisplays, 0) + ".");
        // A record only: the L$ already went to the owner. The reply is not needed.
        ffap_post("/v1/vendor/linden-sale",
            ffap_kv("buyer", (string)payer) + "&amount=" + (string)amount + "&" + ffap_kv("ref", (string)llGenerateKey()));
    }

    http_response(key request_id, integer status, list metadata, string body)
    {
        if (request_id != gReq && request_id != gSyncReq && request_id != gLinkReq) return;
        list fields = ffap_fields(body);
        string code = "";
        if (!ffap_ok(status, fields))
        {
            code = ffap_error(status, fields);
            if (ffap_key_rejected(code))
            {
                llOwnerSay("FFAP no longer accepts this vendor (" + code + "). Touch it to set it up again.");
                ffap_forget_key();
                llResetScript();
            }
        }

        if (request_id == gSyncReq)
        {
            gSyncReq = NULL_KEY;
            if (code == "")
            {
                gSynced = TRUE;
                gStatus = ffap_field(fields, 1);
                if (gStatus == "pending")
                    llOwnerSay("Catalog sent. FFAP staff need to approve you as a merchant before customers can buy with F$.");
                else if (gStatus == "approved")
                    llOwnerSay("Catalog sent: " + (string)llGetListLength(gObjects) + " item(s). This vendor is open.");
            }
            else if (code == "NETWORK") llOwnerSay("FFAP did not answer. Touch the vendor and choose Resync to try again.");
            else llOwnerSay("FFAP did not accept the catalog: " + ffap_field(fields, 2));
            show_status();
            return;
        }

        if (request_id == gLinkReq)
        {
            gLinkReq = NULL_KEY;
            if (code == "")
                llLoadURL(llGetOwner(), "Open your FFAP account page. This link works once and lasts five minutes.", ffap_field(fields, 1));
            else
                llOwnerSay("Could not get an account link right now. Please try again shortly.");
            return;
        }

        gReq = NULL_KEY;

        if (gReqKind == "refund")
        {
            if (code == "") tell("Sorry, that item is out of stock. Your F$ have been returned. Balance: " + ffap_field(fields, 1) + " F$");
            else tell("Sorry, that item is out of stock and the refund did not go through. Please contact the owner of this vendor.");
            release();
            return;
        }

        // --- Purchase ---
        if (code == "NETWORK")
        {
            // Unknown whether the charge happened. Keep asking with the same reference.
            if (gRetries < MAX_RETRIES)
            {
                gRetries++;
                gRetryAt = llGetUnixTime() + RETRY_SECONDS;
                llSetTimerEvent((float)RETRY_SECONDS);
                if (gRetries == 1) tell("FFAP is slow to answer. Please wait a moment...");
                return;
            }
            tell("FFAP could not be reached. If F$ were taken, please contact the owner of this vendor.");
            llInstantMessage(llGetOwner(), "Your FFAP vendor \"" + gName + "\" could not confirm a purchase by "
                + llKey2Name(gUser) + " (reference " + gRef + ").");
            release();
            return;
        }

        if (code != "")
        {
            if (code == "NOT_REGISTERED")
            {
                string apply = "You need to apply for the Fantastic Food Assistance Program first. Touch any FFAP terminal to apply.";
                if (gOfficeUrl != "") apply += " " + gOfficeUrl;
                tell(apply);
            }
            else if (code == "INSUFFICIENT_FUNDS") tell("You do not have enough F$ for that.");
            else if (code == "NOT_APPROVED" || code == "MERCHANT_BLOCKED" || code == "VENDOR_OFF") tell("This vendor is not open right now.");
            else if (code == "SLOW_DOWN") tell("That is a lot of shopping. Please wait a minute and try again.");
            else if (code == "DISABLED") tell("Your FFAP account is disabled. Please contact FFAP staff.");
            else tell("Sorry, that did not work: " + ffap_field(fields, 2));
            release();
            return;
        }

        // OK|purchase id|balance|slot|object name|display name|price charged
        string object = ffap_field(fields, 4);
        if (llGetInventoryType(object) == INVENTORY_NONE)
        {
            // Charged but nothing to hand over: give the F$ back.
            llInstantMessage(llGetOwner(), "Your FFAP vendor \"" + gName + "\" is missing the item \"" + object + "\".");
            gReqKind = "refund";
            gReq = ffap_post("/v1/vendor/refund", "purchase=" + ffap_field(fields, 1));
            return;
        }
        llGiveInventory(gUser, object);
        tell("Enjoy your " + ffap_field(fields, 5) + "! You paid " + ffap_field(fields, 6) + " F$. Balance: " + ffap_field(fields, 2) + " F$");
        release();
    }
}

//#include "enroll_state.lsl"
