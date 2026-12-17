# iPhone and Android coverage

Each row names the closest Android instrumentation journey. Covered refers to the behavior
in the evidence column using isolated fixtures. Partial includes narrower paths and untested
implementations. Gap means the scenario still needs implementation or verification.
Run `python3 check_parity.py` when either phone suite changes. The script checks inventory
and test registration. Review the assertions separately.

| iPhone test | Status | Android journey | Evidence or gap |
| --- | --- | --- | --- |
| `CloudSetupUITests.testGetAPrivateServer` | Gap | none | Hosted provisioning and sign-in |
| `CloudSetupUITests.testHostedSetupStartsWithTheAssistantsName` | Gap | none | Hosted naming and setup |
| `CloudSetupUITests.testYourMacPairsWithACode` | Partial | pairedJourney | Direct link and rejected pin covered, no manual short code |
| `FirstRunUITests.testTheFirstRunStartsWithTheGeneratedNameToKeepChangeOrDrawAgain` | Covered | subscriptionReturn | Draw, edit, save and keep a suggested name |
| `FirstRunUITests.testTheChoiceThenConnectYourPlanWithTheRestUnderMoreProviders` | Partial | subscriptionReturn | Simulated Claude sign-in across backgrounding. Live provider and setup completion untested |
| `PhoneAppLockUITests.testLockCoversOpenSheetsAndAHandedOverAskWaitsForTheUnlock` | Partial | alertsAndFeed | Alert waits behind lock, open sheets and handed-over requests need testing |
| `PhoneAsDeviceUITests.testChatHeaderOpensAssistantPanel` | Gap | none | Settings via menu only |
| `PhoneAsDeviceUITests.testAnUnreachableAssistantCanAlwaysBeForgotten` | Covered | offlineForget | Forget a stored assistant while unreachable |
| `PhoneAsDeviceUITests.testDevicesSaysWhereTheAssistantRunsWithAWayOut` | Covered | navigationAndQuotes | Shows assistant host and local forget confirmation |
| `PhoneAsDeviceUITests.testAQuotedDraftHasItsOwnCopy` | Covered | navigationAndQuotes | Verify only quoted lines reach clipboard and Copied appears |
| `PhoneAsDeviceUITests.testStartFreshFromTheMainChat` | Partial | navigationAndQuotes | Confirm and verify divider, model forgetting untested |
| `PhoneAsDeviceUITests.testTheMacGoingToSleepIsSaidAndTheReplyCarriesOn` | Gap | none | Reconnection exists, sleep-specific status and continuation untested |
| `PhoneLocalModelUITests.testTheProviderSheetListsOnlyWhatFitsTheMac` | Gap | none | No hardware filter |
| `PhoneLocalModelUITests.testRecommendedAndAdvanced` | Gap | none | No advanced runtime controls |
| `PhoneUITests.testUsagePrivacyOnboarding` | Partial | subscriptionReturn | Review conversation sharing off. No Android usage collection or toggle |
| `PhoneUITests.testUsagePrivacy` | Partial | none | Consent dialog exists, sharing not exercised |
| `PhoneUITests.testVisualSurfacesInBothAppearances` | Partial | settingsAndSharing | Theme changes only, visual review pending |
| `PhoneUITests.testReadmeScreenshots` | Gap | none | No screenshot suite |
| `PhoneUITests.testChatSendsAndStreamsTheReply` | Partial | pairedJourney | Send and final response, intermediate deltas unasserted |
| `PhoneUITests.testTaskConsentResumesInChat` | Covered | taskConsent | Decline browser checks, see the paused worker resume in chat |
| `PhoneUITests.testWorkStaysInChat` | Partial | taskConsent | Worker question in chat, full progress UI untested |
| `PhoneUITests.testAWorkersApprovalShowsInItsChat` | Covered | workerApproval | Decline in parent chat and verify decision on server |
| `PhoneUITests.testFeedCardsMenuAndTrackThis` | Partial | approvalAndFeed | Track and verify To-do entry, incomplete menu |
| `PhoneUITests.testFeedSwipeHides` | Partial | alertsAndFeed | Hide by button, no swipe |
| `PhoneUITests.testTrackingTickAndSnooze` | Covered | pairedJourney | Mark done, reopen and verify snooze on server |
| `PhoneUITests.testTappingATrackingItemOpensIt` | Partial | none | Related chat action only |
| `PhoneUITests.testAnUnsentDraftStaysWithTheChat` | Covered | pairedJourney | Switch chats, recreate activity and recover draft |
| `PhoneUITests.testLibraryFilesMediaAndPreview` | Partial | pairedJourney | Upload and save bytes, no inline media preview |
| `PhoneUITests.testSpaceShowsAndKeepsItsState` | Covered | pairedJourney | Change interactive state, refresh and check persisted value |
| `PhoneUITests.testSideMenuSearchSchedulesAndSettings` | Covered | pairedJourney | Search, pause, resume and rename |
| `PhoneUITests.testSoulAndMemoryCards` | Partial | pairedJourney | Read Soul, editing untested |
| `PhoneUITests.testConnectorPageAndBack` | Partial | approvalAndFeed | List only |
| `PhoneUITests.testPickAnthropicModelOnTheSubscription` | Covered | settingsAndSharing | Select catalog model and restore default on scripted subscription |
| `PhoneUITests.testConnectionsListAndDetail` | Partial | settingsAndSharing | Connections list, permission details untested |
| `PhoneUITests.testSignInWithAppleCard` | Gap | none | No Apple sign-in card |
| `PhoneUITests.testMacOnlyCardsSayWhereToDoThem` | Covered | navigationAndQuotes | Messages and cookie import guidance, Mac reminder button |
| `PhoneUITests.testASideChatOpensAgainAfterTheMainChat` | Covered | navigationAndQuotes | Reopen side chat and check its pending request |
| `PhoneUITests.testSettingsOpensAgainAfterDone` | Covered | navigationAndQuotes | Open and close settings twice |
| `PhoneUITests.testTheMenuPutsTheKeyboardAway` | Partial | navigationAndQuotes | Focus dismissed, keyboard visibility unasserted |
| `PhoneUITests.testASwipeFromTheLeftEdgeOpensTheDrawer` | Gap | none | Android uses a menu button |
| `PhoneUITests.testPasswordCards` | Partial | passwordCard | Rejection, current password, mismatch and cancel. Real site submission untested |
| `PhoneUITests.testTheBrowserTabShowsWhatsOpen` | Partial | pairedJourney | Stand-in browser listing and takeover |
| `PhoneUITests.testAnOpenBrowserIsLiveInItsChat` | Gap | none | Live frames limited to Browser screen |
| `PhoneUITests.testLiveBrowserTakeOverAndHandBack` | Partial | pairedJourney | Stand-in browser input and handback only |
| `PlanUITests.testOnlyTheUpgradeButtonBuysAndOnlyItsPlan` | Gap | none | No Play purchase flow |
| `ResetThisDeviceUITests.testNotInTheAppStoresBuild` | Gap | none | Distribution build rules pending |
| `ResetThisDeviceUITests.testResetGoesBackToTheFirstScreen` | Partial | pairedJourney | Forget returns to pairing, full reset untested |
| `TakeOverUITests.testTakeOverTypeAndHandBackWithAMessage` | Partial | pairedJourney | Type and hand back, no handback message |
| `TakeOverUITests.testCopyAndPasteWithTheEditMenu` | Gap | none | Edit menu untested |
| `TakeOverUITests.testTheNotificationOpensTheBrowserInControl` | Partial | alertsAndFeed | Chat alert routing tested, browser control requires a tap |
| `VoiceCallUITests.testACallHearsTheMicrophoneAndSends` | Gap | none | Dictation and playback only, no full call |
