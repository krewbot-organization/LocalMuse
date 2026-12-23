# iPhone and Android coverage

Every iPhone scenario has an Android emulator journey. The rows describe functional checks on isolated fixtures. Covered means the listed behavior was exercised. Partial identifies differences, narrower checks or missing dependencies. Visual fidelity is a separate review. No row certifies pixel equivalence, real credentials or production delivery.

The Android suite also checks backgrounding before a Mac sleeps in `asleepWhileLocked`. Run `python3 check_parity.py` when either suite changes. The script checks inventory and test registration only.

| iPhone test | Status | Android journey | Evidence or gap |
| --- | --- | --- | --- |
| `CloudSetupUITests.testGetAPrivateServer` | Covered | privateServer | Choose Plus, authenticate with the test provider, verify one simulated purchase, provision the fixture and open chat. stripeCheckout covers the first run through Stripe: sign in, leave without paying, pay, wait for the server. Stripe is a stand-in. No live checkout |
| `CloudSetupUITests.testHostedSetupStartsWithTheAssistantsName` | Covered | subscriptionReturn | Test store returns an unconfigured assistant. Another name generates a different suggestion. Skip preserves it over unsaved text, Continue saves an edited name and Back restores it |
| `CloudSetupUITests.testYourMacPairsWithACode` | Covered | cloudAndPlan | Mac option shows Scan QR code without account sign-in. invalidLink launches and cancels the scanner. Direct TLS link tested separately. Physical scan unverified |
| `FirstRunUITests.testTheFirstRunStartsWithTheGeneratedNameToKeepChangeOrDrawAgain` | Covered | subscriptionReturn | Draw, edit, save and keep a suggested name |
| `FirstRunUITests.testTheChoiceThenConnectYourPlanWithTheRestUnderMoreProviders` | Covered | subscriptionReturn | Select ChatGPT, switch to Claude before connecting, search More providers, inspect OpenRouter key form, validate manual Claude token and complete scripted code sign-in across recreation |
| `PhoneAppLockUITests.testLockCoversOpenSheetsAndAHandedOverAskWaitsForTheUnlock` | Covered | lockAndShare | Cover Settings, hide shared text, ignore untrusted intent text and send a confirmed Ask question once after unlock while preserving the draft |
| `PhoneAsDeviceUITests.testChatHeaderOpensAssistantPanel` | Covered | pairedJourney | Open the assistant panel from the face and visit schedules |
| `PhoneAsDeviceUITests.testAnUnreachableAssistantCanAlwaysBeForgotten` | Covered | offlineForget | Forget a stored assistant while unreachable |
| `PhoneAsDeviceUITests.testBackgroundReply` | Covered | assistantContinuity | Background during streaming, resume and verify the completed report against server history. Android does not exercise iOS Live Activities. |
| `PhoneAsDeviceUITests.testSwitchFromSettingsAndReturnToSingleAssistant` | Covered | assistantContinuity | Pair two isolated servers, switch without leaving Settings, forget one locally and verify the remaining server ID and composer. |
| `PhoneAsDeviceUITests.testAddUsesPairingAndCancelKeepsExistingAssistant` | Covered | assistantContinuity | Open Connect your own, reject a broken link, cancel back to the drawer and pair the other server. |
| `PhoneAsDeviceUITests.testDevicesRecapsClientsAndOffersInvitation` | Covered | assistantContinuity | Hide host and self removal, confirm invitation, check the sensitive clipboard marker and server identity, then clear the test clipboard. |
| `PhoneAsDeviceUITests.testAQuotedDraftHasItsOwnCopy` | Covered | navigationAndQuotes | Clipboard contains only the quoted lines and Copied appears |
| `PhoneAsDeviceUITests.testStartFreshFromTheMainChat` | Covered | navigationAndQuotes | Check model recall before and after the divider using actual scripted model input |
| `PhoneAsDeviceUITests.testTheMacGoingToSleepIsSaidAndTheReplyCarriesOn` | Covered | sleepAndStream | Stream interrupted by server sleep. Check Devices, delayed send exactly once, resumed reply and answer after wake |
| `PhoneLocalModelUITests.testTheProviderSheetListsOnlyWhatFitsTheMac` | Covered | modelProvider | Pair with the iPhone test server, open Model settings for the 24 GB Mac, verify Qwen 3.5 9B is offered and Qwen4 35B hidden, cancel before download |
| `PhoneLocalModelUITests.testRecommendedAndAdvanced` | Covered | modelUpgrade | On the 64 GB fixture verify Loaded, signed catalog upgrade in progress, Advanced selection, context controls and return to Recommended. Stand-in runtime |
| `PhoneUITests.testUsagePrivacyOnboarding` | Covered | subscriptionReturn | Verify usage on and conversation sharing off by default, toggle each independently and restore chat sharing off |
| `PhoneUITests.testUsagePrivacy` | Covered | settingsAndSharing | Toggle device usage in Privacy & Security and verify persistence on a direct connection. No relay upload |
| `PhoneUITests.testVisualSurfacesInBothAppearances` | Covered | showcase | Capture light and dark Chat, Feed, To-do and Library plus other surfaces. Check composer clearance and selected tabs. Visual differences remain |
| `PhoneUITests.testReadmeScreenshots` | Covered | showcase | Use the iPhone README seed for the restaurant, calendar, trip, documents and tracking items |
| `PhoneUITests.testChatSendsAndStreamsTheReply` | Covered | sleepAndStream | Assert a partial response before the final words appear |
| `PhoneUITests.testTaskConsentResumesInChat` | Covered | taskConsent | Decline browser checks and see the paused worker resume in chat |
| `PhoneUITests.testWorkStaysInChat` | Covered | workerApproval | Stop the worker from its parent chat and inspect the read-only work log |
| `PhoneUITests.testABuyCardSaysWhatTheButtonDoes` | Covered | macAndBuy | Check plain assistant text, one-time approval and server-side rejection of a synthetic purchase |
| `PhoneUITests.testServerOnTheMac` | Covered | macAndBuy | Mac name and tool count, connection details, setup help, an approved search and the disconnected Mac response |
| `PhoneUITests.testAWorkersApprovalShowsInItsChat` | Covered | workerApproval | Decline the request in its parent chat and verify rejection on the server |
| `PhoneUITests.testFeedCardsMenuAndTrackThis` | Covered | approvalAndFeed | Long press, search disclosure, actions, move to To-do and verify persistence. Gmail labels covered in alertsAndFeed |
| `PhoneUITests.testFeedSwipeHides` | Covered | alertsAndFeed | Swipe and hide two posts, then verify an empty Feed |
| `PhoneUITests.testTrackingTickAndSnooze` | Covered | pairedJourney | Close today, reopen, long-press and snooze until next week. Verify server state |
| `PhoneUITests.testTappingATrackingItemOpensIt` | Covered | pairedJourney | Open details, source and chat actions. Toggle the item twice in the dialog |
| `PhoneUITests.testAnUnsentDraftStaysWithTheChat` | Covered | pairedJourney | Switch chats, recreate the activity and recover the encrypted draft |
| `PhoneUITests.testLibraryFilesMediaAndPreview` | Covered | pairedJourney | Check Files, Spaces, Media and Markdown preview, transfer and compare attachment bytes |
| `PhoneUITests.testSpaceShowsAndKeepsItsState` | Covered | pairedJourney | Interact with a WebView, refresh and check persisted state on the server |
| `PhoneUITests.testSideMenuSearchSchedulesAndSettings` | Covered | pairedJourney | Search, open a hit, pause and resume a schedule, rename the assistant |
| `PhoneUITests.testSoulAndMemoryCards` | Covered | pairedJourney | Show only SOUL.md and MEMORY.md cards, append to Soul, reopen, cancel a Memory edit and verify both server pages |
| `PhoneUITests.testConnectorPageAndBack` | Covered | approvalAndFeed | Open Example Notes, inspect actions and return to the connector list |
| `PhoneUITests.testPickAnthropicModelOnTheSubscription` | Covered | settingsAndSharing | Choose the catalog model and restore the default |
| `PhoneUITests.testConnectionsListAndDetail` | Covered | settingsAndSharing | Mail account, Send emails permission, Notion search and Composio key form. External connections untested |
| `PhoneUITests.testSignInWithAppleCard` | Covered | cloudAndPlan | Android signs in with Google. Verify its card in Settings and its absence from Chats, the account page, automatic join and account deletion. googleAccount and googleApproval cover the first run, restarts, approvals, removal and sign out. accountServers covers what each of the account's servers waits for. Google, the accounts service and the servers are stand-ins |
| `PhoneUITests.testMacOnlyCardsSayWhereToDoThem` | Covered | navigationAndQuotes | Messages and cookie import guidance, Mac reminder button |
| `PhoneUITests.testASideChatOpensAgainAfterTheMainChat` | Covered | navigationAndQuotes | Reopen a side chat and verify its pending request |
| `PhoneUITests.testSettingsOpensAgainAfterDone` | Covered | navigationAndQuotes | Open and close Settings twice |
| `PhoneUITests.testTheMenuPutsTheKeyboardAway` | Covered | navigationAndQuotes | Assert Android keyboard insets and composer focus before and after opening the drawer |
| `PhoneUITests.testASwipeFromTheLeftEdgeOpensTheDrawer` | Covered | pairedJourney | Swipe from the left edge and navigate through the drawer |
| `PhoneUITests.testPasswordCards` | Covered | passwordCard | Rejected password, current password focus, mismatch, correction, cancel and masked vault login form |
| `PhoneUITests.testTheBrowserTabShowsWhatsOpen` | Covered | liveBrowser | Open-session count and page title in the assistant panel. Empty state covered by pairedJourney |
| `PhoneUITests.testAnOpenBrowserIsLiveInItsChat` | Covered | liveBrowser | In-chat live frames from a local Chromium WebView with a simulated desktop browser bridge |
| `PhoneUITests.testLiveBrowserTakeOverAndHandBack` | Covered | liveBrowser | Take control, focus a field, enter text and hand back on a fixture page. Desktop Chrome unverified |
| `PlanUITests.testOnlyTheUpgradeButtonBuysAndOnlyItsPlan` | Covered | cloudAndPlan | Tap the name and storage text without purchasing. Verify only Upgrade to Plus buys Plus once. stripePlan covers the plan of an account paid through Stripe: Apply now, the storage warning, a scheduled change and Manage subscription. Stand-in stores only |
| `ResetThisDeviceUITests.testNotInTheAppStoresBuild` | Covered | cloudAndPlan | Check reset hidden in distribution mode and locally test a release build signed with the test key |
| `ResetThisDeviceUITests.testResetGoesBackToTheFirstScreen` | Covered | cloudAndPlan | Typed RESET clears local credentials and returns to welcome |
| `TakeOverUITests.testTakeOverTypeAndHandBackWithAMessage` | Covered | liveBrowser | Verify both ownership cards, keyboard visibility, frame size, handback by message and receipt on the fixture |
| `TakeOverUITests.testCopyAndPasteWithTheEditMenu` | Covered | liveBrowser | Use the contextual menu to paste, type, select and copy a word, paste it back and verify the resulting title |
| `TakeOverUITests.testTheNotificationOpensTheBrowserInControl` | Covered | liveBrowser | Tap the Android notification in the system shade after recreation. The browser waits for unlock and opens control. Connected delivery only |
| `VoiceCallUITests.testACallHearsTheMicrophoneAndSends` | Covered | voiceCall | Enable calls, recreate, recognize speech from the emulator microphone with KREWBOT_EMULATOR_AUDIO_PORT, verify one send, spoken reply, listening again and hangup. No physical hardware |
