package com.krewbot.android

import com.krewbot.android.Checkout.Phase
import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Test

class CheckoutTest {
    private inner class Phone(val scope: CoroutineScope, val cloud: FakeAccounts = FakeAccounts()) {
        val key = softwareKey()
        var google: GoogleSignIn = { fakeGoogleToken(it) }
        val account = KrewBotAccount(cloud, MemoryStore(), scope, { key }, "Pixel", { google(it) })
        val opened = mutableListOf<String>()
        val record = MemoryStore()
        var clock = 1_000_000L
        /** Runs after each wait, which takes no real time. */
        var waited: () -> Unit = {}
        val checkout = fresh()
        fun fresh() = Checkout(account, scope, record, { opened.add(it) }, { clock }) { clock += it; waited(); delay(1) }
        suspend fun until(checkout: Checkout = this.checkout, phase: (Phase) -> Boolean) { while (!phase(checkout.phase)) delay(1) }
        suspend fun paying(tier: Tier = Tier.Base) { checkout.buy(tier); until { it == Phase.Paying } }
    }
    private fun test(work: suspend CoroutineScope.() -> Unit) = runBlocking {
        withTimeout(20_000) { coroutineScope { work(); coroutineContext.cancelChildren() } }
    }

    @Test fun stripesLinks() {
        assertEquals(StripeReturn.Paid("cs_test_a1B2"), StripeReturn.read("krewbot://stripe?session=cs_test_a1B2"))
        assertEquals(StripeReturn.Back, StripeReturn.read("krewbot://stripe"))
        for (link in listOf("cancelled=1", "session=", "session=cs_test_a%20b", "session=cs_test_a/../b", "session=sub_1", "x=cs_test_a"))
            assertEquals(link, StripeReturn.Cancelled, StripeReturn.read("krewbot://stripe?$link"))
        for (link in listOf(null, "", "krewbot://pair?session=cs_test_a", "https://stripe?session=cs_test_a", "not a link"))
            assertNull(link, StripeReturn.read(link))
    }

    @Test fun signsInPaysAndWaitsForTheServer() = test {
        val phone = Phone(this)
        phone.cloud.placedAfter = 3
        phone.paying(Tier.Plus)
        assertTrue(phone.account.approved)
        assertEquals("https://checkout.stripe.com/c/pay/${phone.cloud.sessions.keys.single()}", phone.opened.single())
        assertEquals("plus", phone.cloud.sessions.values.single())
        phone.checkout.wentBehind()
        assertTrue(phone.checkout.returned(phone.cloud.pay()))
        phone.checkout.cameBack()
        phone.until { it is Phase.Ready }
        assertEquals(Phase.Ready("bought"), phone.checkout.phase)
        assertNull(phone.record.data)
        assertEquals("bought", phone.account.status!!.assistants.single().aid)
    }

    @Test fun closingGoogleOrStripeBuysNothing() = test {
        val phone = Phone(this)
        phone.google = { throw AccountError("cancelled") }
        phone.checkout.buy(Tier.Base)
        phone.until { it == Phase.Idle }
        phone.google = { fakeGoogleToken(it) }
        phone.paying()
        phone.checkout.returned("krewbot://stripe?cancelled=1")
        assertEquals(Phase.Idle, phone.checkout.phase)
        phone.paying()
        phone.checkout.wentBehind()
        phone.checkout.cameBack()
        phone.until { it == Phase.Idle }
        assertEquals(0, phone.cloud.assistants.length())
    }

    @Test fun paidButTheBrowserWasClosed() = test {
        val phone = Phone(this)
        phone.paying()
        phone.cloud.pay()
        phone.cloud.place()
        phone.checkout.wentBehind()
        phone.checkout.cameBack()
        phone.until { it is Phase.Ready }
    }

    @Test fun aSlowServerNeverMeansPayingTwice() = test {
        val phone = Phone(this)
        phone.cloud.placedAfter = 1000
        phone.paying()
        phone.checkout.returned(phone.cloud.pay())
        phone.until { it is Phase.Failed }
        assertTrue((phone.checkout.phase as Phase.Failed).words.startsWith("Your payment went through"))
        phone.cloud.placedAfter = 0
        phone.checkout.again()
        phone.until { it is Phase.Ready }
        assertEquals(1, phone.opened.size)
        assertEquals(1, phone.cloud.sessions.size)
    }

    @Test fun aPurchaseSurvivesTheAppBeingEnded() = test {
        val phone = Phone(this)
        phone.paying()
        val later = phone.fresh()
        assertEquals(Phase.Idle, later.phase)
        later.returned(phone.cloud.pay())
        phone.until(later) { it is Phase.Ready }
    }

    @Test fun linksThisPhoneDidNotAskForDoNothing() = test {
        val phone = Phone(this)
        phone.account.signIn()
        phone.checkout.returned("krewbot://stripe?session=cs_test_planted")
        assertEquals(Phase.Idle, phone.checkout.phase)
        // A day later neither.
        phone.paying()
        phone.clock += 25 * 3600_000L
        val later = phone.fresh()
        later.returned(phone.cloud.pay())
        assertEquals(Phase.Idle, later.phase)
        assertFalse("cloud/checkout/done" in phone.cloud.calls)
    }

    @Test fun badMomentsAreTriedAgainAndAnswersAreNot() = test {
        for (code in listOf("offline", "try_later", "rate_limited")) {
            val phone = Phone(this)
            phone.paying()
            phone.cloud.refuse["cloud/checkout/done"] = code
            phone.checkout.returned(phone.cloud.pay())
            phone.until { it is Phase.Ready }
        }
        val phone = Phone(this)
        phone.paying()
        phone.cloud.refuse["cloud/checkout/done"] = "other_account"
        phone.checkout.returned(phone.cloud.pay())
        phone.until { it is Phase.Failed }
        assertNull(phone.record.data)
    }

    @Test fun oneServerPerAccount() = test {
        val phone = Phone(this)
        phone.account.signIn()
        phone.cloud.refuse["cloud/checkout"] = "one_per_account"
        phone.checkout.buy(Tier.Base)
        phone.until { it == Phase.AlreadyHave }
        assertTrue(phone.opened.isEmpty())
    }

    @Test fun anotherDeviceApprovesFirst() = test {
        val cloud = FakeAccounts(autoJoin = false)
        val tablet = Phone(this, cloud).apply { account.signIn() }
        val phone = Phone(this, cloud)
        phone.google = { fakeGoogleToken(it) + "2" }
        phone.checkout.buy(Tier.Base)
        phone.until { it == Phase.Approving }
        while (!cloud.waiting(phone.account.did!!)) delay(1)
        assertTrue(phone.opened.isEmpty())
        cloud.approve(phone.account.did!!, tablet.key, emptyList())
        phone.until { it == Phase.Paying }
    }

    @Test fun signingOutForgetsThePurchase() = test {
        val phone = Phone(this)
        phone.paying()
        phone.checkout.reset()
        assertEquals(Phase.Idle, phone.checkout.phase)
        assertNull(phone.record.data)
    }

    private fun facts(tier: String = "plus", state: String = "active", store: String = "stripe", size: String = tier, used: Long = 0,
                      pending: String? = null, sellable: Boolean = true, invited: Boolean = false): PlanFacts {
        val sub = obj("store" to store, "tier" to tier, "state" to state, "autoRenew" to true, "endsAt" to 1796342400L)
        pending?.let { sub.put("pendingTier", it).put("pendingAt", 1796342400L) }
        val one = obj("aid" to "a", "place" to "hosted", "name" to "Malu", "size" to size, "storage" to obj("usedBytes" to used, "quotaBytes" to 1))
        if (!invited) one.put("subscription", sub)
        val status = AccountStatus(obj("code" to "", "autoJoin" to true, "status" to "active", "assistants" to org.json.JSONArray(listOf(one)),
            "devices" to org.json.JSONArray(), "approvals" to org.json.JSONArray(), "hosted" to org.json.JSONArray(),
            "sellable" to obj("stripe" to org.json.JSONArray(if (sellable) listOf("base", "plus", "pro") else listOf("base", "plus")))))
        return PlanFacts(status, status.assistants.single())
    }

    @Test fun whatEachPlanOffers() {
        val plus = facts()
        assertEquals(listOf(PlanFacts.Action.Downgrade, PlanFacts.Action.Current, PlanFacts.Action.Upgrade), Tier.entries.map(plus::action))
        assertEquals(PlanFacts.Action.NotSold, facts(sellable = false).action(Tier.Pro))
        assertTrue(facts(pending = "base").action(Tier.Base) is PlanFacts.Action.Scheduled)
        // Only the store that sold it changes it, and only while it runs.
        for (none in listOf(facts(state = "ended"), facts(store = "appstore"), facts(invited = true, tier = "base")))
            assertEquals(PlanFacts.Action.None, none.action(Tier.Pro))
        assertFalse(plus.waitsForSleep)
        assertTrue(facts(size = "base").waitsForSleep)
        assertEquals("Payment didn't go through", facts(state = "grace").summary)
    }

    @Test fun aSmallerPlanThatHoldsLessSaysSo() {
        val gb = 1_073_741_824L
        assertNull(facts(used = 10 * gb).warning(Tier.Base))
        val words = facts(used = 42 * gb).warning(Tier.Base)!!
        assertTrue(words, words.startsWith("You store 42 GB; Base holds 10 GB: from ") && words.contains("until you delete 32 GB."))
    }
}
