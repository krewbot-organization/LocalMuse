# Changelog

## [1.7.43](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.42...v1.7.43) (2027-01-02)


### Features

* KrewBot says in the chat when a promise is due or hasn't come, and no app lists them ([#507](https://github.com/krewbot-organization/LocalMuse/issues/507)) ([f7aa753](https://github.com/krewbot-organization/LocalMuse/commit/f7aa7536329d5fa53099d5e8e457e9fae086d8bf))
* the owner is asked once before mail, calendars and Drive files go to a model that may train on them ([#497](https://github.com/krewbot-organization/LocalMuse/issues/497)) ([4469947](https://github.com/krewbot-organization/LocalMuse/commit/4469947e61ec8ff852cffd9b9b80031c70ee2ad7))


### Bug Fixes

* a summary request on a local model fits its window ([#505](https://github.com/krewbot-organization/LocalMuse/issues/505)) ([680ea4a](https://github.com/krewbot-organization/LocalMuse/commit/680ea4ad6a33973a070177a9a74afb260626c1ec))
* an account log read on a connection that died in a suspend is sent once more at once ([#504](https://github.com/krewbot-organization/LocalMuse/issues/504)) ([d5293b4](https://github.com/krewbot-organization/LocalMuse/commit/d5293b486d13105ab78dd6847c1f3021047a7b26))
* the back button, swipe actions and the list beside the chat react to taps again ([#509](https://github.com/krewbot-organization/LocalMuse/issues/509)) ([390b319](https://github.com/krewbot-organization/LocalMuse/commit/390b3199802efef47af62a393e61a5670acf4f16))
* the live view asks Chrome for the next picture only once one was taken ([#510](https://github.com/krewbot-organization/LocalMuse/issues/510)) ([d6ac602](https://github.com/krewbot-organization/LocalMuse/commit/d6ac602e4850a3714cab83477253fba7a971887a))
* the log counts what the chat said about promises, and what was answered ([#508](https://github.com/krewbot-organization/LocalMuse/issues/508)) ([e2fd6d4](https://github.com/krewbot-organization/LocalMuse/commit/e2fd6d4b917a12f931728236271e1ea52818ad31))

## [1.7.42](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.41...v1.7.42) (2027-01-02)


### Features

* a repeating task's run goes through its whole list, and the next starts where it stopped ([#487](https://github.com/krewbot-organization/LocalMuse/issues/487)) ([a1c233e](https://github.com/krewbot-organization/LocalMuse/commit/a1c233e95f89850d3998424a4a493fe5aad19d7a))
* a scheduled run is stopped after two hours of working time ([#494](https://github.com/krewbot-organization/LocalMuse/issues/494)) ([2c28d74](https://github.com/krewbot-organization/LocalMuse/commit/2c28d745ea422978773f5c4e996b760a5fcfc9c5))
* a To-do from a mail closes once the person has answered it ([#480](https://github.com/krewbot-organization/LocalMuse/issues/480)) ([729c9ae](https://github.com/krewbot-organization/LocalMuse/commit/729c9aee8e9c43f120cbcb6e5dbdcb0493cd72c2))
* asks once about what somebody promised and hasn't come ([#486](https://github.com/krewbot-organization/LocalMuse/issues/486)) ([da915a8](https://github.com/krewbot-organization/LocalMuse/commit/da915a88302e5be357a96ab03907ea0a7966a901))
* news that clashes with a plan in the next 48 hours comes as one message ([#491](https://github.com/krewbot-organization/LocalMuse/issues/491)) ([2106394](https://github.com/krewbot-organization/LocalMuse/commit/2106394dcf0598ebdce22d6fd2df222ddcceb2a5))
* plans next to the news, with the next step to say yes to ([#482](https://github.com/krewbot-organization/LocalMuse/issues/482)) ([113b008](https://github.com/krewbot-organization/LocalMuse/commit/113b00806065892b1a74a0509c12fa1912fe871d))
* promises are found in the owner's text messages ([#495](https://github.com/krewbot-organization/LocalMuse/issues/495)) ([5e4b8ef](https://github.com/krewbot-organization/LocalMuse/commit/5e4b8efed424e3d04ee9bbb82e856e5397e5aa6d))
* promises in mail are noted, for the owner only ([#481](https://github.com/krewbot-organization/LocalMuse/issues/481)) ([a7ac993](https://github.com/krewbot-organization/LocalMuse/commit/a7ac993011b5ea29eb8898f847b88298b144f677))
* the check-in posts an event only when there's something new about it ([#469](https://github.com/krewbot-organization/LocalMuse/issues/469)) ([3a8841f](https://github.com/krewbot-organization/LocalMuse/commit/3a8841fc663bf0be41a2bb348e768b31e1b48a51))
* the Feed says what it looks for, and lets you change it ([#499](https://github.com/krewbot-organization/LocalMuse/issues/499)) ([a0c97bc](https://github.com/krewbot-organization/LocalMuse/commit/a0c97bce07e10768cb936b58a69674c71a3d3e45))
* the Feed works out what someone is into from their own chats ([#468](https://github.com/krewbot-organization/LocalMuse/issues/468)) ([1fa3e5d](https://github.com/krewbot-organization/LocalMuse/commit/1fa3e5d181a922ae4d2fd1733d458f7f18281efa))
* the Mac finds new texts that name a day or time, when the server asks ([#479](https://github.com/krewbot-organization/LocalMuse/issues/479)) ([cd63f87](https://github.com/krewbot-organization/LocalMuse/commit/cd63f87ce285224244db540d281bf287265ed3a7))
* the promises list says when texts were last looked through ([#498](https://github.com/krewbot-organization/LocalMuse/issues/498)) ([58c03ed](https://github.com/krewbot-organization/LocalMuse/commit/58c03ede26600642ac064ed4cceb67ad8b7071e0))
* the week ahead as one Feed post on Sunday afternoon ([#475](https://github.com/krewbot-organization/LocalMuse/issues/475)) ([7ac59aa](https://github.com/krewbot-organization/LocalMuse/commit/7ac59aa2c26bce933508cef61f91f6dc3daf08ae))
* To-do shows what matters now on top ([#492](https://github.com/krewbot-organization/LocalMuse/issues/492)) ([58d710c](https://github.com/krewbot-organization/LocalMuse/commit/58d710c49b640148a9cbcbc77b5d09d4fb45e402))


### Bug Fixes

* a call goes on after AirPods come or go, or a phone call is put on hold ([#490](https://github.com/krewbot-organization/LocalMuse/issues/490)) ([7f7e344](https://github.com/krewbot-organization/LocalMuse/commit/7f7e344f091c3b25836fb79f9e702b92e93743c4))
* a chat no longer hangs after a refused summary retry on a local model ([#496](https://github.com/krewbot-organization/LocalMuse/issues/496)) ([79ac702](https://github.com/krewbot-organization/LocalMuse/commit/79ac702397f76722cead40e5018f7067da4b4360))
* a hung browser step doesn't hold a memory move, and a browser's close says why ([#488](https://github.com/krewbot-organization/LocalMuse/issues/488)) ([01af190](https://github.com/krewbot-organization/LocalMuse/commit/01af19015acf0fdd2f060012c86f87e08c15a057))
* a long press on a chat never opens it ([#478](https://github.com/krewbot-organization/LocalMuse/issues/478)) ([c1dbcf4](https://github.com/krewbot-organization/LocalMuse/commit/c1dbcf41101289917855c3d9bc112ef5efc06b15))
* a model that lists only the core is shown unlisted tools as the run_tool calls that run them ([#493](https://github.com/krewbot-organization/LocalMuse/issues/493)) ([a5e3219](https://github.com/krewbot-organization/LocalMuse/commit/a5e32194b6d64aeda631bcf2d691a6e12de09ce9))
* talking over a call's reply pauses and stops it, short phrases included ([#484](https://github.com/krewbot-organization/LocalMuse/issues/484)) ([36bfe2f](https://github.com/krewbot-organization/LocalMuse/commit/36bfe2fc73b5cb8d68b85df8aa944aceb969703b))
* task runners read as build runners in every form ([#501](https://github.com/krewbot-organization/LocalMuse/issues/501)) ([7bc7ea0](https://github.com/krewbot-organization/LocalMuse/commit/7bc7ea02276348a6dc9e56aaf3104b20b991bfd4))
* the apps know the promise calls and event the server has ([#489](https://github.com/krewbot-organization/LocalMuse/issues/489)) ([bb2f793](https://github.com/krewbot-organization/LocalMuse/commit/bb2f7938554630b3f69a730919ce2bd4f5f6a62e))
* the Feed looks for news on a worked-out topic as soon as it counts ([#503](https://github.com/krewbot-organization/LocalMuse/issues/503)) ([ee00c71](https://github.com/krewbot-organization/LocalMuse/commit/ee00c71b759cd278ec29e29fb91f3b22dc2882cb))
* the meeting idea says when it really comes ([#477](https://github.com/krewbot-organization/LocalMuse/issues/477)) ([e0f04c4](https://github.com/krewbot-organization/LocalMuse/commit/e0f04c497af0f036fe34878e0892addf7e9db7de))
* two app tests no longer fail from mid-January on ([#485](https://github.com/krewbot-organization/LocalMuse/issues/485)) ([411bf5f](https://github.com/krewbot-organization/LocalMuse/commit/411bf5f6a65338242e52b134d7f789094d3a7a21))

## [1.7.41](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.40...v1.7.41) (2027-01-01)


### Features

* a scheduled task that couldn't do its job counts as failed ([#472](https://github.com/krewbot-organization/LocalMuse/issues/472)) ([5831c47](https://github.com/krewbot-organization/LocalMuse/commit/5831c4706cf66c0a958040d482081d5fa7dd536d))
* urgent ends by itself, account notices are one question, and old To-do items are asked about in one go ([#465](https://github.com/krewbot-organization/LocalMuse/issues/465)) ([4773a5b](https://github.com/krewbot-organization/LocalMuse/commit/4773a5b63362fb0886a14e6afcc468682cd92b3d))


### Bug Fixes

* a chat id without its service part, MEMORY.md in the check-in, and an empty Notes folder ([#470](https://github.com/krewbot-organization/LocalMuse/issues/470)) ([7029945](https://github.com/krewbot-organization/LocalMuse/commit/7029945643b80e535c8709a21052d9c4f1b43748))
* old repeating events are listed, and a calendar is read alongside other work ([#473](https://github.com/krewbot-organization/LocalMuse/issues/473)) ([9ec3742](https://github.com/krewbot-organization/LocalMuse/commit/9ec37421c622edf1ba9a02eded1c1f6256889610))

## [1.7.40](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.39...v1.7.40) (2027-01-01)


### Features

* a scheduled task's command KrewBot can't read goes back to the agent instead of asking ([#464](https://github.com/krewbot-organization/LocalMuse/issues/464)) ([773c58c](https://github.com/krewbot-organization/LocalMuse/commit/773c58cf0d6b10ddeeda9d054293f5a161bd8dda))
* the daily news run gets only what it needs ([#463](https://github.com/krewbot-organization/LocalMuse/issues/463)) ([3b94c76](https://github.com/krewbot-organization/LocalMuse/commit/3b94c761ea31ae41f2c3b542b898586b3c3d18f4))
* three new ideas: birthdays, important documents, subscriptions ([#445](https://github.com/krewbot-organization/LocalMuse/issues/445)) ([820c70d](https://github.com/krewbot-organization/LocalMuse/commit/820c70dcf6e5d6bb306f497701a9683b37562fc0))
* yearly renewals and price increases from mail go to To-do ([#460](https://github.com/krewbot-organization/LocalMuse/issues/460)) ([f9d3fca](https://github.com/krewbot-organization/LocalMuse/commit/f9d3fca87a98b083bd69fccc224cb311bbe646ad))


### Bug Fixes

* checks before a command that needs your yes work in more situations ([#467](https://github.com/krewbot-organization/LocalMuse/issues/467)) ([7f4fd1e](https://github.com/krewbot-organization/LocalMuse/commit/7f4fd1e35bf2e430e5ef6a7fa1d957ef2d2844fe))
* the Feed's interests survive the nightly memory pass, an old feed.md counts, and a skipped daily news pass logs why ([#462](https://github.com/krewbot-organization/LocalMuse/issues/462)) ([2052607](https://github.com/krewbot-organization/LocalMuse/commit/20526070fc1334e72dfa049b3e27d20d5675fb56))

## [1.7.39](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.38...v1.7.39) (2026-12-31)


### Features

* coming dates are said from 9:00, with the birthdays on your calendars ([#459](https://github.com/krewbot-organization/LocalMuse/issues/459)) ([6de5a7b](https://github.com/krewbot-organization/LocalMuse/commit/6de5a7b20463e77ff5dc08af8cd04bc587d9a18c))
* the check-in doesn't repeat what it already told you ([#451](https://github.com/krewbot-organization/LocalMuse/issues/451)) ([e6eda2c](https://github.com/krewbot-organization/LocalMuse/commit/e6eda2cd5960ffce42d8416f1abbd36ccaab6a1d))


### Bug Fixes

* a card asked in a worker's chat after the worker ended can be answered ([#458](https://github.com/krewbot-organization/LocalMuse/issues/458)) ([75c7cab](https://github.com/krewbot-organization/LocalMuse/commit/75c7cab9a6bf6baff63907a572ad3484a2d5deda))

## [1.7.38](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.37...v1.7.38) (2026-12-31)


### Features

* a new user's first chat offers three ideas to start with ([#444](https://github.com/krewbot-organization/LocalMuse/issues/444)) ([e089f6c](https://github.com/krewbot-organization/LocalMuse/commit/e089f6c7d1d8cc547b15660e1aed4b59ab7a9d6f))
* a scheduled task's history, and a warning when it keeps failing or didn't run ([#454](https://github.com/krewbot-organization/LocalMuse/issues/454)) ([67a3c3f](https://github.com/krewbot-organization/LocalMuse/commit/67a3c3f36ce7b8b2251df6100c3aa6ca9a370629))
* smoother first days: notifications, the first model download, the Mac app and Gmail ([#449](https://github.com/krewbot-organization/LocalMuse/issues/449)) ([6a2cb65](https://github.com/krewbot-organization/LocalMuse/commit/6a2cb65c9e55c844162e2fbe7991750f2a83c288))
* the phone connects sooner away from home, and sends a waiting message sooner ([#446](https://github.com/krewbot-organization/LocalMuse/issues/446)) ([7404c93](https://github.com/krewbot-organization/LocalMuse/commit/7404c93deefdd85d3b4325221273d5e959bb5679))


### Bug Fixes

* a call stopped before it ran keeps saying so when the engine's late result comes ([#455](https://github.com/krewbot-organization/LocalMuse/issues/455)) ([399cf05](https://github.com/krewbot-organization/LocalMuse/commit/399cf05b6bd211cba373aa1aad3e4f483a64809b))
* a device's first message is counted within minutes ([#447](https://github.com/krewbot-organization/LocalMuse/issues/447)) ([81e8c35](https://github.com/krewbot-organization/LocalMuse/commit/81e8c358d525091a7f928c607aa15a1e9bdfa60c))
* a state file that can't be saved no longer stops the server; log why a browser starts on the browser machine ([#442](https://github.com/krewbot-organization/LocalMuse/issues/442)) ([272421a](https://github.com/krewbot-organization/LocalMuse/commit/272421a6e97485bb265f67fd180bc5f826c26ba2))
* an OpenCode left running by a crashed or killed server is ended at the next start ([#452](https://github.com/krewbot-organization/LocalMuse/issues/452)) ([365276c](https://github.com/krewbot-organization/LocalMuse/commit/365276c40b1020fe83d12852a9053684f32d060b))
* an urgent item due today is mentioned in the morning check-in ([#450](https://github.com/krewbot-organization/LocalMuse/issues/450)) ([2e46aaf](https://github.com/krewbot-organization/LocalMuse/commit/2e46aaf77302847246129dc46c712dc19df1b305))
* lighter background runs, quicker calendars and captcha pages, and a Feed that knows Gmail is connected ([#448](https://github.com/krewbot-organization/LocalMuse/issues/448)) ([f00d80d](https://github.com/krewbot-organization/LocalMuse/commit/f00d80ddc1de7b5ce2b883320221d8523f28ed8c))
* send a gateway message once more on a new connection when the kept one fails ([#440](https://github.com/krewbot-organization/LocalMuse/issues/440)) ([8e9d889](https://github.com/krewbot-organization/LocalMuse/commit/8e9d8891b5d42070278703dc297f886376119d0c))

## [1.7.37](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.36...v1.7.37) (2026-12-30)


### Features

* the apps' switch for messages KrewBot sends on its own (alpha, not listed) ([#424](https://github.com/krewbot-organization/LocalMuse/issues/424)) ([b77bfba](https://github.com/krewbot-organization/LocalMuse/commit/b77bfba34e341d200f17f0db93b0b47c5f93746a))
* two counts of messages KrewBot sent on its own, in the usage report ([#435](https://github.com/krewbot-organization/LocalMuse/issues/435)) ([89d0d97](https://github.com/krewbot-organization/LocalMuse/commit/89d0d9704a492143b20b5a8de25ae00caf57f9ad))


### Bug Fixes

* check keys on elements in closed shadow roots and a page's shortcut keys ([#436](https://github.com/krewbot-organization/LocalMuse/issues/436)) ([2560ab7](https://github.com/krewbot-organization/LocalMuse/commit/2560ab71b6c1044f429a07e7c9e1fb0dad007bc4))
* code blocks wrap on the iPhone, and the moving-in question is shorter ([#430](https://github.com/krewbot-organization/LocalMuse/issues/430)) ([c1a3927](https://github.com/krewbot-organization/LocalMuse/commit/c1a3927495d776b6a31fe4c81dd5b0630afa9aae))

## [1.7.36](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.35...v1.7.36) (2026-12-29)


### Bug Fixes

* check key presses on the focused element in every frame ([#432](https://github.com/krewbot-organization/LocalMuse/issues/432)) ([de0237c](https://github.com/krewbot-organization/LocalMuse/commit/de0237c6308c76e989fba6eb777656cf4742d2de))

## [1.7.35](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.34...v1.7.35) (2026-12-29)


### Features

* combine PDFs into one, with a contents page ([#412](https://github.com/krewbot-organization/LocalMuse/issues/412)) ([1137efd](https://github.com/krewbot-organization/LocalMuse/commit/1137efd6051fdadcd72fe6d516a99ee3c13e84b4))
* guided setup starts with moving in from another AI and offers the morning brief after mail ([#409](https://github.com/krewbot-organization/LocalMuse/issues/409)) ([1581005](https://github.com/krewbot-organization/LocalMuse/commit/1581005de1da05b154a703fe4406daf26886d148))
* save email attachments as files in the Library ([#410](https://github.com/krewbot-organization/LocalMuse/issues/410)) ([fc13ee5](https://github.com/krewbot-organization/LocalMuse/commit/fc13ee5f04e16c81fc2b73449f1e2b0f3facc80a))
* save Gmail and Outlook attachments as files too ([#411](https://github.com/krewbot-organization/LocalMuse/issues/411)) ([a7f4ce3](https://github.com/krewbot-organization/LocalMuse/commit/a7f4ce3fc76fcb6d0d326bfb0a95c383362e328a))


### Bug Fixes

* a calendar event posted to the Feed by its address is that event, not a refused app link ([#406](https://github.com/krewbot-organization/LocalMuse/issues/406)) ([0dcd898](https://github.com/krewbot-organization/LocalMuse/commit/0dcd898a64e128e02d40de7337c5c6f56f8ea022))
* a chat near a small window's edge keeps getting answers when its summary has no room ([#413](https://github.com/krewbot-organization/LocalMuse/issues/413)) ([ef2dce5](https://github.com/krewbot-organization/LocalMuse/commit/ef2dce53c0b22cea8b7e3f2ad1250ca1099353a1))
* a task refused for its missing prompt is shown its own call as a reminder ([#416](https://github.com/krewbot-organization/LocalMuse/issues/416)) ([ee89dea](https://github.com/krewbot-organization/LocalMuse/commit/ee89deaaaa7ea247f4d659a073c3a66aee9dc373))
* codes and link details are masked before conversations are shared ([#418](https://github.com/krewbot-organization/LocalMuse/issues/418)) ([68c1719](https://github.com/krewbot-organization/LocalMuse/commit/68c1719471de2e6a62f0755f48a6506f30e40c97))
* say why a desktop task waits ([#420](https://github.com/krewbot-organization/LocalMuse/issues/420)) ([7e65439](https://github.com/krewbot-organization/LocalMuse/commit/7e654397c06859be67d41b7a1aa13a0287e311a7))
* tests wait for the read they check, not a fixed time ([#415](https://github.com/krewbot-organization/LocalMuse/issues/415)) ([692ef0b](https://github.com/krewbot-organization/LocalMuse/commit/692ef0b0832be00cbf5b1716e76e0c606d3946b6))
* the Mac app does less work while a reply streams or a desktop task runs ([#421](https://github.com/krewbot-organization/LocalMuse/issues/421)) ([7dddab6](https://github.com/krewbot-organization/LocalMuse/commit/7dddab6d0342426ddd922854fd9dac7d9ad93ccc))
* the repeat test accepts a call refused while only words are taken ([#429](https://github.com/krewbot-organization/LocalMuse/issues/429)) ([3b6e7a0](https://github.com/krewbot-organization/LocalMuse/commit/3b6e7a07394b7cd545ddb5b660a702410a037681))
* the sharing switch says what it includes ([#419](https://github.com/krewbot-organization/LocalMuse/issues/419)) ([a0716fd](https://github.com/krewbot-organization/LocalMuse/commit/a0716fd5ce9d2a3f30b6a4ec44b64024801af0e5))

## [1.7.34](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.33...v1.7.34) (2026-12-29)


### Bug Fixes

* a browser short of memory moves even while the agent is busy; a page crash in the cap counts like a close ([#403](https://github.com/krewbot-organization/LocalMuse/issues/403)) ([1dacf28](https://github.com/krewbot-organization/LocalMuse/commit/1dacf28adc4efdf35ceeac9ea8cf40ce16b9aea7))
* a friend session refused for a limit no longer pauses the owner's own background passes ([#401](https://github.com/krewbot-organization/LocalMuse/issues/401)) ([e72f252](https://github.com/krewbot-organization/LocalMuse/commit/e72f2524c1e9f6bfaf026512049d6e272c3e8783))
* a task left without its prompt, and a shortened id, are refused with what to send instead ([#404](https://github.com/krewbot-organization/LocalMuse/issues/404)) ([c971b7b](https://github.com/krewbot-organization/LocalMuse/commit/c971b7b366a6242ad08dff9db6183ba1948de366))
* card-details test guards the card field; captcha test waits for the checkbox ([#398](https://github.com/krewbot-organization/LocalMuse/issues/398)) ([c5aa020](https://github.com/krewbot-organization/LocalMuse/commit/c5aa0201f398ba6b85ed937be87c5e4a1d374ac5))
* card-details test keeps each field's last value when requests arrive out of order ([#396](https://github.com/krewbot-organization/LocalMuse/issues/396)) ([639d8cd](https://github.com/krewbot-organization/LocalMuse/commit/639d8cd9ff7c608a42407ccb56933cdf651f980d))
* KrewBot's own tools called without their prefix get their real name, not an approval card ([#402](https://github.com/krewbot-organization/LocalMuse/issues/402)) ([d00cbbe](https://github.com/krewbot-organization/LocalMuse/commit/d00cbbee3246265a570aae09d2ec60669cb59869))
* only the owner's messages set the time zone the check-ins follow ([#400](https://github.com/krewbot-organization/LocalMuse/issues/400)) ([b0c5988](https://github.com/krewbot-organization/LocalMuse/commit/b0c5988e8355f1b455aa2f74e2124fe717e39f7f))
* pages that crash together in the browser's memory cap count as one loss ([#405](https://github.com/krewbot-organization/LocalMuse/issues/405)) ([52dd60f](https://github.com/krewbot-organization/LocalMuse/commit/52dd60f44bfc36f1361226b39e0418aeee3652f6))
* the idle hand-over log line names what its due times are for and keeps them readable ([#399](https://github.com/krewbot-organization/LocalMuse/issues/399)) ([46bef0f](https://github.com/krewbot-organization/LocalMuse/commit/46bef0fe78a26ac893e7889d0028dad9d6140950))

## [1.7.33](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.32...v1.7.33) (2026-12-28)


### Bug Fixes

* actions on one browser page run one at a time ([#389](https://github.com/krewbot-organization/LocalMuse/issues/389)) ([fd97467](https://github.com/krewbot-organization/LocalMuse/commit/fd974676aabfb9e9077c939b65cf86a1ac58d864))
* card details are never typed by the assistant ([#391](https://github.com/krewbot-organization/LocalMuse/issues/391)) ([97f3364](https://github.com/krewbot-organization/LocalMuse/commit/97f336429268886a23f098dd136a357b866c199b))
* hosted assistants keep a wake time while a model limit holds; free models get the usual tool list in passes ([#394](https://github.com/krewbot-organization/LocalMuse/issues/394)) ([7a89e9f](https://github.com/krewbot-organization/LocalMuse/commit/7a89e9faf169c965979b9574d488d18711d113e5))
* move a browser squeezed for memory to the browser machine, else keep it open ([#395](https://github.com/krewbot-organization/LocalMuse/issues/395)) ([0e0c6b2](https://github.com/krewbot-organization/LocalMuse/commit/0e0c6b25ba3b2c36b99110580158175e86b86b85))
* shorter prompts for memory passes and new chats on local models ([#392](https://github.com/krewbot-organization/LocalMuse/issues/392)) ([bf88532](https://github.com/krewbot-organization/LocalMuse/commit/bf8853294c160068263d621e560c8faf2fc3cbf2))

## [1.7.32](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.31...v1.7.32) (2026-12-26)


### Bug Fixes

* a chat woken by a worker's result gets its instructions and tools ([#384](https://github.com/krewbot-organization/LocalMuse/issues/384)) ([30bad68](https://github.com/krewbot-organization/LocalMuse/commit/30bad68d7571dec42399370892a98f15aca2a4f2))
* the daily ideas pass is offered only its idea tools ([#387](https://github.com/krewbot-organization/LocalMuse/issues/387)) ([31ed433](https://github.com/krewbot-organization/LocalMuse/commit/31ed433d2be37a8028962afc3bd2a936507ba380))
* the database check removes an earlier check's folder when there's nothing to compact ([#386](https://github.com/krewbot-organization/LocalMuse/issues/386)) ([e998906](https://github.com/krewbot-organization/LocalMuse/commit/e9989060694f6baa81619b8dbaef6ff6e401726f))
* the permission check reads every spelling of a command line the same way ([#388](https://github.com/krewbot-organization/LocalMuse/issues/388)) ([c9509dd](https://github.com/krewbot-organization/LocalMuse/commit/c9509dd770d95cbb733a314195f3a1c9610e7b84))

## [1.7.31](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.30...v1.7.31) (2026-12-25)


### Bug Fixes

* a call to a tool that doesn't exist is refused with the nearest real one, not asked about on a card ([#383](https://github.com/krewbot-organization/LocalMuse/issues/383)) ([204f71e](https://github.com/krewbot-organization/LocalMuse/commit/204f71eaeabae491c2d3ae92c9be06dfda84194e))
* a local model's first load no longer waits for good when the hidden start read is summarized first ([#380](https://github.com/krewbot-organization/LocalMuse/issues/380)) ([86223c0](https://github.com/krewbot-organization/LocalMuse/commit/86223c0d0b11045c875efc6cfb591b545710caf0))
* at 32K and 48K a local model's new chats are no longer summarized before their first call ([#382](https://github.com/krewbot-organization/LocalMuse/issues/382)) ([fcd8490](https://github.com/krewbot-organization/LocalMuse/commit/fcd8490912720d704c3b55d78ebdad3ebc200175))

## [1.7.30](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.29...v1.7.30) (2026-12-25)


### Bug Fixes

* a failed check-in no longer drops the changes it was about to report ([#377](https://github.com/krewbot-organization/LocalMuse/issues/377)) ([45f5e73](https://github.com/krewbot-organization/LocalMuse/commit/45f5e737367e35976be9d04453da90f3b7b38c7c))
* a local reply that only thinks until its output limit is asked once more, thinking off ([#378](https://github.com/krewbot-organization/LocalMuse/issues/378)) ([0b16a4d](https://github.com/krewbot-organization/LocalMuse/commit/0b16a4d569ce6ad1d06693c04c192cc0f0be272f))
* bundle llama-server b13445 with the Inkling patch ([#375](https://github.com/krewbot-organization/LocalMuse/issues/375)) ([68ce5cc](https://github.com/krewbot-organization/LocalMuse/commit/68ce5cc9faf1e44834d57c7a20a3d9edbad93060))
* the idle database check gives way to the person and recovers from an interrupted run ([#379](https://github.com/krewbot-organization/LocalMuse/issues/379)) ([94592e4](https://github.com/krewbot-organization/LocalMuse/commit/94592e4a3928ab0c168bf30d3d1b6b55584d0c82))

## [1.7.29](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.28...v1.7.29) (2026-12-25)


### Features

* search_everywhere searches connected Gmail and Outlook mail ([#374](https://github.com/krewbot-organization/LocalMuse/issues/374)) ([6cc314d](https://github.com/krewbot-organization/LocalMuse/commit/6cc314d10c2cac2e7baa4ae88fa836f2943b700c))


### Bug Fixes

* a mail search that misses shows what's near, and a full page says how many more matched ([#373](https://github.com/krewbot-organization/LocalMuse/issues/373)) ([4b86aa0](https://github.com/krewbot-organization/LocalMuse/commit/4b86aa0e1a2b01089aca8b29accedfc485ad34b7))
* a new release is a pre-release from the start ([#371](https://github.com/krewbot-organization/LocalMuse/issues/371)) ([4109132](https://github.com/krewbot-organization/LocalMuse/commit/41091320093b4b3f624ee7b663d3d209fa6c88b2))

## [1.7.28](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.27...v1.7.28) (2026-12-24)


### Bug Fixes

* a call the reply ended before it finished doesn't look finished ([#365](https://github.com/krewbot-organization/LocalMuse/issues/365)) ([f7706c5](https://github.com/krewbot-organization/LocalMuse/commit/f7706c53f80a560e8fa47fbdd5b74b0dbbaf93e0))
* a dev release no longer moves the container image's latest tag ([#366](https://github.com/krewbot-organization/LocalMuse/issues/366)) ([5d5571f](https://github.com/krewbot-organization/LocalMuse/commit/5d5571f48205b7c714e6f8cb39295b724de8fe20))
* a move to your own server runs this release and says plainly when it can't ([#367](https://github.com/krewbot-organization/LocalMuse/issues/367)) ([04aa5de](https://github.com/krewbot-organization/LocalMuse/commit/04aa5de69d28969d263f79cf81782bdbebba28e7))
* an id passed back in the brackets a tool listed it in is the same id ([#368](https://github.com/krewbot-organization/LocalMuse/issues/368)) ([63bc32d](https://github.com/krewbot-organization/LocalMuse/commit/63bc32d938aa28e0cfb6dd5a1ff6d273105ed78a))
* hold back a reply that is only call markup, whatever tool it names ([#362](https://github.com/krewbot-organization/LocalMuse/issues/362)) ([0ba9de6](https://github.com/krewbot-organization/LocalMuse/commit/0ba9de6545f77b9bafb7510d3368ff394e3e563c))
* the repeat test allows a call the stop cuts off before it runs ([#364](https://github.com/krewbot-organization/LocalMuse/issues/364)) ([de1bf14](https://github.com/krewbot-organization/LocalMuse/commit/de1bf145b6e4dd07962a536b57e93ff70500108c))
* the worker-slot test holds its first worker until it has checked, not on a timer ([#370](https://github.com/krewbot-organization/LocalMuse/issues/370)) ([89cdb47](https://github.com/krewbot-organization/LocalMuse/commit/89cdb47b588e3c18addb4e83fcd56b8ec1285ac2))

## [1.7.27](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.26...v1.7.27) (2026-12-24)


### Bug Fixes

* a move's browser check says who was refused and what the folder was ([#358](https://github.com/krewbot-organization/LocalMuse/issues/358)) ([165e1fc](https://github.com/krewbot-organization/LocalMuse/commit/165e1fcb5843e84ec4c91d6e727496fa02430696))
* Apple Calendar's event list shows the start of each event's notes ([#350](https://github.com/krewbot-organization/LocalMuse/issues/350)) ([b83c64f](https://github.com/krewbot-organization/LocalMuse/commit/b83c64f166f48fc455c1de87965e98f70efa34be))
* file system fix for hosted and Docker ([c292994](https://github.com/krewbot-organization/LocalMuse/commit/c292994e95260654d2687a26484ef9f6274f226f))

## [1.7.26](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.25...v1.7.26) (2026-12-23)


### Features

* a run stops repeating the same call; wrong argument names are named ([#354](https://github.com/krewbot-organization/LocalMuse/issues/354)) ([9be7bea](https://github.com/krewbot-organization/LocalMuse/commit/9be7bea4302599f5301a591b4615f9acf20fdbbd))


### Bug Fixes

* an approved action stands alone in its note; a Buy card marks an extra that isn't ticked ([6fd507b](https://github.com/krewbot-organization/LocalMuse/commit/6fd507b2d8ab358fc9b3f695dbf0cd9228c05fb4))
* keep unreadable tool-call markup out of the chat, ask the model once more ([#353](https://github.com/krewbot-organization/LocalMuse/issues/353)) ([30df9e8](https://github.com/krewbot-organization/LocalMuse/commit/30df9e8bf4eefaa23cdc345c0d22257f18fb1dde))
* the free models say their limit where they're chosen, and never give a time when they're used up ([#344](https://github.com/krewbot-organization/LocalMuse/issues/344)) ([6088f7c](https://github.com/krewbot-organization/LocalMuse/commit/6088f7c19343c4ca19d23d29abd594821718a1a3))

## [1.7.25](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.24...v1.7.25) (2026-12-23)


### Features

* a chat says "Summarizing this long chat…" while the local model summarizes it ([#338](https://github.com/krewbot-organization/LocalMuse/issues/338)) ([bcf093a](https://github.com/krewbot-organization/LocalMuse/commit/bcf093aa1180c02cb410fb3a5c3eb65896e4272f))
* cards show everything that goes out; files in your own folders are read without a card ([cbd35e2](https://github.com/krewbot-organization/LocalMuse/commit/cbd35e227f1f6bbaf0a1aad5c32dc935ea4cffa1))
* deleting a calendar event asks, unless KrewBot made it ([20e7613](https://github.com/krewbot-organization/LocalMuse/commit/20e7613b182ca00d7d879b071d27bb34e85a9ea7))
* small changes that can be undone run without a card ([6fb27cf](https://github.com/krewbot-organization/LocalMuse/commit/6fb27cf5ab93a4ef196267e01f775a04317e74bb))
* the one search looks in Contacts too ([#337](https://github.com/krewbot-organization/LocalMuse/issues/337)) ([ae112bf](https://github.com/krewbot-organization/LocalMuse/commit/ae112bfd15ca20864bffc1e783773dce35665a77))


### Bug Fixes

* a chat reply continues on a page the assistant showed ([#331](https://github.com/krewbot-organization/LocalMuse/issues/331)) ([495e288](https://github.com/krewbot-organization/LocalMuse/commit/495e2883eaae267d00fa72e545ac9a8b5e5c415d))
* a look at a page held for a card keeps it open ([105d952](https://github.com/krewbot-organization/LocalMuse/commit/105d952a5a13ac24914d83e6ba55547cc338a2de))
* A photo is made one the model can see: HEIC and big photos become a JPEG under 5 MB ([#325](https://github.com/krewbot-organization/LocalMuse/issues/325)) ([503ae82](https://github.com/krewbot-organization/LocalMuse/commit/503ae823aa825cfa367c900df26c8c171d4d8311))
* a vault command's long output saved by the engine is masked too ([#343](https://github.com/krewbot-organization/LocalMuse/issues/343)) ([a09423d](https://github.com/krewbot-organization/LocalMuse/commit/a09423d86afafe86477101783fc43eff1b1e8960))
* iCloud mail signs in with the mailbox name, then the full address ([#329](https://github.com/krewbot-organization/LocalMuse/issues/329)) ([2e609a1](https://github.com/krewbot-organization/LocalMuse/commit/2e609a17f40da1bad74e5011c686b1a80ce1eaf0))
* memory passes write nothing after shutdown begins ([de9b051](https://github.com/krewbot-organization/LocalMuse/commit/de9b05182d60617eac7ebd349003e42cbd827ae6))
* messages sent for the person are signed with their name or not at all ([76d7fbb](https://github.com/krewbot-organization/LocalMuse/commit/76d7fbbc1876025116444673a519bc41177e44f7))

## [1.7.24](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.23...v1.7.24) (2026-12-23)


### Features

* A picture the model can't see isn't taken, and the person is told ([#323](https://github.com/krewbot-organization/LocalMuse/issues/323)) ([9ea97ba](https://github.com/krewbot-organization/LocalMuse/commit/9ea97bad50e12fc89c28e19d18ea7e2a92fddc5f))
* one search over mail, Messages, Notes, calendars, memory and chats ([#311](https://github.com/krewbot-organization/LocalMuse/issues/311)) ([37c8035](https://github.com/krewbot-organization/LocalMuse/commit/37c803533baad7bf0cbcb4186208bb9a50c75a5e))
* replies wake the chat that owns the plan ([#315](https://github.com/krewbot-organization/LocalMuse/issues/315)) ([1f45a02](https://github.com/krewbot-organization/LocalMuse/commit/1f45a02092e27738edf61de54e3232cb379faa3e))


### Bug Fixes

* a memory refusal from the local model is not treated as a crash ([#328](https://github.com/krewbot-organization/LocalMuse/issues/328)) ([e26e611](https://github.com/krewbot-organization/LocalMuse/commit/e26e6111eba3055cd5a356758e606b835312ad7d))
* A model download whose part is already whole finishes without asking again ([#320](https://github.com/krewbot-organization/LocalMuse/issues/320)) ([d814b4c](https://github.com/krewbot-organization/LocalMuse/commit/d814b4cafa10e968591d22394536affdc87b9fcd))
* a trip search with dates doesn't ask; cookie walls are recognised however they're worded ([#330](https://github.com/krewbot-organization/LocalMuse/issues/330)) ([096512e](https://github.com/krewbot-organization/LocalMuse/commit/096512eb11e420881e63a954da87fa8553df3ac1))
* Date fields shown whole in the browser snapshot; a model for a newer KrewBot says so ([#318](https://github.com/krewbot-organization/LocalMuse/issues/318)) ([90f0ea3](https://github.com/krewbot-organization/LocalMuse/commit/90f0ea31d14efde2ff0ccac574ae83969a9952ce))
* Free models refused again after their time: "may not be back until tomorrow" ([#313](https://github.com/krewbot-organization/LocalMuse/issues/313)) ([50dda4a](https://github.com/krewbot-organization/LocalMuse/commit/50dda4a9dfad9c30e99a05f707b4189b251c46db))
* local model finishes a slot's cache save before handing the slot to a chat ([#327](https://github.com/krewbot-organization/LocalMuse/issues/327)) ([b91b5df](https://github.com/krewbot-organization/LocalMuse/commit/b91b5dfbf5b1fe8448e3ee64eb648c245287ced2))
* Memory keeps the current version of a fact, and brings up dates two weeks ahead ([#326](https://github.com/krewbot-organization/LocalMuse/issues/326)) ([09d33a5](https://github.com/krewbot-organization/LocalMuse/commit/09d33a503ba90178b33cb3cac4599c106919cff2))
* name every Reminders list; watches tell only what's new ([#310](https://github.com/krewbot-organization/LocalMuse/issues/310)) ([96771cf](https://github.com/krewbot-organization/LocalMuse/commit/96771cfafab44a1469b210ee7fef8a325d9b5a96))
* Reasoning before a bare &lt;/think&gt; stays out of the reply, on every engine ([#312](https://github.com/krewbot-organization/LocalMuse/issues/312)) ([cdba039](https://github.com/krewbot-organization/LocalMuse/commit/cdba039bb4fd59fce215f03a66cec80aff2e2f81))
* Scheduled runs due under a known model limit wait for it, then run once ([#314](https://github.com/krewbot-organization/LocalMuse/issues/314)) ([b4647e1](https://github.com/krewbot-organization/LocalMuse/commit/b4647e1c55ae6f638e4afd0a7c9f853ad0a058cd))
* The updates worker answers a range past a file's end with 416 ([#321](https://github.com/krewbot-organization/LocalMuse/issues/321)) ([4dcc7a0](https://github.com/krewbot-organization/LocalMuse/commit/4dcc7a02e753950c8b1d5b42ac8b37c0c5519781))

## [1.7.23](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.22...v1.7.23) (2026-12-22)


### Features

* Assistant follow-through, Mac apps, searches and fixes ([#307](https://github.com/krewbot-organization/LocalMuse/issues/307)) ([15fd1cb](https://github.com/krewbot-organization/LocalMuse/commit/15fd1cb71ea08342e11d43f0f4a4759b07ffbc22))


### Bug Fixes

* A picture a model can't read no longer stops the chat ([#305](https://github.com/krewbot-organization/LocalMuse/issues/305)) ([61298ba](https://github.com/krewbot-organization/LocalMuse/commit/61298bab96f368289b9a6b31d9f0f07595189bbb))
* Background runs give their browser pages back ([#302](https://github.com/krewbot-organization/LocalMuse/issues/302)) ([92abc9f](https://github.com/krewbot-organization/LocalMuse/commit/92abc9f0750c6e6c8835b4629a4c73042fe7a982))
* Clicking an option of a drop-down list chooses it ([#304](https://github.com/krewbot-organization/LocalMuse/issues/304)) ([e3b58aa](https://github.com/krewbot-organization/LocalMuse/commit/e3b58aa92b4952ea10e1c7c2272ee401a4071fcd))
* Files dropped on or pasted into the Mac message field become attachments ([#309](https://github.com/krewbot-organization/LocalMuse/issues/309)) ([de58063](https://github.com/krewbot-organization/LocalMuse/commit/de580632f3fc9b233a05eda586a23a942497223c))
* Say when the free models' messages come back, and that the message is kept ([#308](https://github.com/krewbot-organization/LocalMuse/issues/308)) ([8c1696a](https://github.com/krewbot-organization/LocalMuse/commit/8c1696ab56210fc7d7434d1c067d3f7767c41546))
* When the free web search runs out, KrewBot searches in its browser ([#306](https://github.com/krewbot-organization/LocalMuse/issues/306)) ([a4c09c8](https://github.com/krewbot-organization/LocalMuse/commit/a4c09c801c1f744e33b1718829ae91f4730af04d))

## [1.7.22](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.21...v1.7.22) (2026-12-21)


### Bug Fixes

* A throttled assistant's browser moves to its browser machine ([#301](https://github.com/krewbot-organization/LocalMuse/issues/301)) ([8f69bce](https://github.com/krewbot-organization/LocalMuse/commit/8f69bce15dac1d79c0543dee0328082a538edbe7))
* Files the assistant moves into its workspace open in the app ([#298](https://github.com/krewbot-organization/LocalMuse/issues/298)) ([4304917](https://github.com/krewbot-organization/LocalMuse/commit/430491763d29317d25e97b9fbf6db9fb7c167ee1))
* scans enter contests without needless cards ([#300](https://github.com/krewbot-organization/LocalMuse/issues/300)) ([94cf7e9](https://github.com/krewbot-organization/LocalMuse/commit/94cf7e979db14db5d6bb4e13c44ffa5716d2fd24))

## [1.7.21](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.20...v1.7.21) (2026-12-21)


### Features

* Buy cards say what a button without a label does, and ask again when the price changes ([#292](https://github.com/krewbot-organization/LocalMuse/issues/292)) ([58c5c58](https://github.com/krewbot-organization/LocalMuse/commit/58c5c58d3e1a5f99269b251866c0847429fcf464))
* **connections:** MCP servers that run on your Mac ([#286](https://github.com/krewbot-organization/LocalMuse/issues/286)) ([6d3124c](https://github.com/krewbot-organization/LocalMuse/commit/6d3124c6c31f3a92b0a41fd1b953c6fc76039a26))
* **mail:** attachments can be listed, opened and searched ([#295](https://github.com/krewbot-organization/LocalMuse/issues/295)) ([7bf60bb](https://github.com/krewbot-organization/LocalMuse/commit/7bf60bb91f872b569ee4baec89bba6bbe2b297e9))
* **mail:** search and threads cover every folder but Trash, Junk and Drafts ([#288](https://github.com/krewbot-organization/LocalMuse/issues/288)) ([d60312f](https://github.com/krewbot-organization/LocalMuse/commit/d60312f9fa3ae4251f77548fbed0ae5de4b1b58c))


### Bug Fixes

* **mail:** mail and calendar times are shown in the person's own time zone ([#291](https://github.com/krewbot-organization/LocalMuse/issues/291)) ([7732b7a](https://github.com/krewbot-organization/LocalMuse/commit/7732b7a49a15463552a7e0b74bf23149a95b2b8e))
* Messages waiting behind a worker's answer survive a restart, and stopped ones stay stopped ([#297](https://github.com/krewbot-organization/LocalMuse/issues/297)) ([c138a18](https://github.com/krewbot-organization/LocalMuse/commit/c138a18fe0b08d485954b9d785191347d86d8601))
* Stop also stops a message waiting behind a worker's answer ([#296](https://github.com/krewbot-organization/LocalMuse/issues/296)) ([9d77665](https://github.com/krewbot-organization/LocalMuse/commit/9d7766588d4ed08e480eb519b7e9f5f977e6f0fe))
* the times and days the agent reads are in the person's own time zone ([#294](https://github.com/krewbot-organization/LocalMuse/issues/294)) ([442afca](https://github.com/krewbot-organization/LocalMuse/commit/442afcaf5e7cfc76de50f8fe2580fd58fae39855))


### Performance Improvements

* **mac:** the Mac server's helper processes start without loading the whole server ([#293](https://github.com/krewbot-organization/LocalMuse/issues/293)) ([7ec9777](https://github.com/krewbot-organization/LocalMuse/commit/7ec97779f260c90d02bb1b37177d09670ef9882f))
* **mail:** a search over every folder takes fewer round trips ([#290](https://github.com/krewbot-organization/LocalMuse/issues/290)) ([acbfb87](https://github.com/krewbot-organization/LocalMuse/commit/acbfb875336adb5002e25e1bd0bf2d07785a1af4))

## [1.7.20](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.19...v1.7.20) (2026-12-21)


### Bug Fixes

* **cua:** a Finder rename no longer hangs behind macOS's folder prompt ([#283](https://github.com/krewbot-organization/LocalMuse/issues/283)) ([9a806b3](https://github.com/krewbot-organization/LocalMuse/commit/9a806b3ff05e789d1dbee67835f2edc3b4e97200))
* list an alpha feature's tools only while it's on ([#284](https://github.com/krewbot-organization/LocalMuse/issues/284)) ([fcf65dc](https://github.com/krewbot-organization/LocalMuse/commit/fcf65dce00cd0a12d02f4b657f114580df04d077))
* replies stay with their message, and the "Buy something" card works in more languages ([#287](https://github.com/krewbot-organization/LocalMuse/issues/287)) ([3e068c6](https://github.com/krewbot-organization/LocalMuse/commit/3e068c6a2e560107ba27a486bbf5a436ecf8f903))
* write the enabled skills' folder only where it changed ([#282](https://github.com/krewbot-organization/LocalMuse/issues/282)) ([8bec27d](https://github.com/krewbot-organization/LocalMuse/commit/8bec27dec7135836f1c88fee6f87c955697f8cd4))

## [1.7.19](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.18...v1.7.19) (2026-12-21)


### Bug Fixes

* only a real summary replaces a chat's older turns ([#280](https://github.com/krewbot-organization/LocalMuse/issues/280)) ([98b290e](https://github.com/krewbot-organization/LocalMuse/commit/98b290e7e3da5d4c389fb8eea7a671aef68fba07))
* stable context by default on every provider; reminders post in their chat ([#279](https://github.com/krewbot-organization/LocalMuse/issues/279)) ([8ea189e](https://github.com/krewbot-organization/LocalMuse/commit/8ea189e07cf52219f70461ac7c55913c8a132d16))

## [1.7.18](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.17...v1.7.18) (2026-12-20)


### Bug Fixes

* **mac:** ask for a browser's cookie key once and remember the answer ([#277](https://github.com/krewbot-organization/LocalMuse/issues/277)) ([d8e3faa](https://github.com/krewbot-organization/LocalMuse/commit/d8e3faa61db6feb4cc6f2075242f873d5d2bd009))

## [1.7.17](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.16...v1.7.17) (2026-12-20)


### Bug Fixes

* **permissions:** heredoc bodies are data; Always for one sourced file ([#275](https://github.com/krewbot-organization/LocalMuse/issues/275)) ([22d0593](https://github.com/krewbot-organization/LocalMuse/commit/22d0593fea6e30041d4e94bcc9ac4a6176ab7d5c))

## [1.7.16](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.15...v1.7.16) (2026-12-20)


### Bug Fixes

* **hosted:** Chrome runs under a memory cap; a memory watchdog closes the oldest browser ([#273](https://github.com/krewbot-organization/LocalMuse/issues/273)) ([2605c21](https://github.com/krewbot-organization/LocalMuse/commit/2605c21356f205b1a1393296c6e995b259adc4bd))

## [1.7.15](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.14...v1.7.15) (2026-12-20)


### Bug Fixes

* **cua:** refused input doesn't block, Finder control at setup, no title-bar corner clicks ([#269](https://github.com/krewbot-organization/LocalMuse/issues/269)) ([c799ce3](https://github.com/krewbot-organization/LocalMuse/commit/c799ce355cc90d5e51c7e23e55472d23aaf347d9))

## [1.7.14](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.13...v1.7.14) (2026-12-20)


### Bug Fixes

* **cua:** errors that sent nothing don't block the next action; type into named fields, close with Cmd+W ([#267](https://github.com/krewbot-organization/LocalMuse/issues/267)) ([9038672](https://github.com/krewbot-organization/LocalMuse/commit/90386722f502009905eb383d95d56204140dae3e))

## [1.7.13](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.12...v1.7.13) (2026-12-20)


### Bug Fixes

* **cua:** clearer unconfirmed-action refusals, reads past the gate, picker prompt at setup ([#263](https://github.com/krewbot-organization/LocalMuse/issues/263)) ([a4351a6](https://github.com/krewbot-organization/LocalMuse/commit/a4351a6b5f813bb54c80dc2e537dec19cd5a84ef))

## [1.7.12](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.11...v1.7.12) (2026-12-20)


### Bug Fixes

* hosted storage folder: repair a torn index at boot, unmount on stop, report to the cloud ([#264](https://github.com/krewbot-organization/LocalMuse/issues/264)) ([05b9be8](https://github.com/krewbot-organization/LocalMuse/commit/05b9be8a5bac97145c1f7121950cd2bfcde64ca9))

## [1.7.11](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.10...v1.7.11) (2026-12-19)


### Features

* answer calendar invites (accept, decline, maybe) ([#258](https://github.com/krewbot-organization/LocalMuse/issues/258)) ([e5c737a](https://github.com/krewbot-organization/LocalMuse/commit/e5c737a245cc6b080367e043f829b4a814df4a1f))
* watches end after their report; minimum watch interval ([#257](https://github.com/krewbot-organization/LocalMuse/issues/257)) ([8550810](https://github.com/krewbot-organization/LocalMuse/commit/8550810c821627038c1b2c5cabee39bae7b0a0a1))


### Bug Fixes

* an ongoing watch knows what it already reported ([#261](https://github.com/krewbot-organization/LocalMuse/issues/261)) ([88e07f7](https://github.com/krewbot-organization/LocalMuse/commit/88e07f73c89ee9a8d5c326089e6e4c354b957a7c))
* **calendar:** recognise the account's other addresses on invites ([#260](https://github.com/krewbot-organization/LocalMuse/issues/260)) ([fb6e87e](https://github.com/krewbot-organization/LocalMuse/commit/fb6e87ede9ef331d5f911a6edfa3c3aac206c339))

## [1.7.10](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.9...v1.7.10) (2026-12-19)


### Features

* sensitive details: kept in memory, masked, and a card with an Always per destination ([#253](https://github.com/krewbot-organization/LocalMuse/issues/253)) ([9f308b8](https://github.com/krewbot-organization/LocalMuse/commit/9f308b8f7ef5605aba8ce65c15a078aae565d324))


### Bug Fixes

* mail_read can read past 20,000 characters ([#256](https://github.com/krewbot-organization/LocalMuse/issues/256)) ([13a4877](https://github.com/krewbot-organization/LocalMuse/commit/13a4877584b91aa2c5325c2687df4beb83284013))
* **telemetry:** shared conversations keep tool names, not what tools read ([#254](https://github.com/krewbot-organization/LocalMuse/issues/254)) ([afa6819](https://github.com/krewbot-organization/LocalMuse/commit/afa68197916bc741fc7b4e65ccebd74e48067233))

## [1.7.9](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.8...v1.7.9) (2026-12-19)


### Bug Fixes

* check summaries on your model server as on this Mac ([#249](https://github.com/krewbot-organization/LocalMuse/issues/249)) ([cd18c44](https://github.com/krewbot-organization/LocalMuse/commit/cd18c44c1b68c87a5e431b570e9cf53a47a616cb))
* repair compaction summaries for every provider ([#251](https://github.com/krewbot-organization/LocalMuse/issues/251)) ([3bb5a14](https://github.com/krewbot-organization/LocalMuse/commit/3bb5a14db546ba51ddd24fa17f841bce0dff63d5))
* retry cut-off compaction summaries on every provider ([#252](https://github.com/krewbot-organization/LocalMuse/issues/252)) ([10be765](https://github.com/krewbot-organization/LocalMuse/commit/10be76573c738c3eec3747418584df8c899398a9))

## [1.7.8](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.7...v1.7.8) (2026-12-19)


### Bug Fixes

* message ids in mail results, click cards that name what they act on, summaries without headings ([#247](https://github.com/krewbot-organization/LocalMuse/issues/247)) ([595ab3e](https://github.com/krewbot-organization/LocalMuse/commit/595ab3e0f2495ef5bc43386000ddcb4d25a4e058))

## [1.7.7](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.6...v1.7.7) (2026-12-19)


### Features

* mail move and flag, contact create and edit, schedule skip dates, quiet watches ([#243](https://github.com/krewbot-organization/LocalMuse/issues/243)) ([ad22a0e](https://github.com/krewbot-organization/LocalMuse/commit/ad22a0e01b09382b4c8cfaaefe73830efdc01b7e))


### Bug Fixes

* **local:** apply the list's chat template with or without the stable context ([#238](https://github.com/krewbot-organization/LocalMuse/issues/238)) ([ce912e0](https://github.com/krewbot-organization/LocalMuse/commit/ce912e02de4b1e6f32638492e1ad43f9f20e37a3))
* **local:** retry a summary that reaches the output limit, then trim it ([#240](https://github.com/krewbot-organization/LocalMuse/issues/240)) ([21b407a](https://github.com/krewbot-organization/LocalMuse/commit/21b407ad4c9f2a4de1c4942856d4d9a74b2ad239))
* **local:** the model list's maxContext caps the context on every engine ([#245](https://github.com/krewbot-organization/LocalMuse/issues/245)) ([33aaa30](https://github.com/krewbot-organization/LocalMuse/commit/33aaa30af4d0cb214409abd086bc917621336d14))
* **voice:** tap-only approvals on calls, stale-call guards, voice dip and a synthetic echo check ([#244](https://github.com/krewbot-organization/LocalMuse/issues/244)) ([29c04ea](https://github.com/krewbot-organization/LocalMuse/commit/29c04ea1f7d0d9ea47d54761460c648dad6a7ab7))

## [1.7.6](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.5...v1.7.6) (2026-12-18)


### Features

* computer use on the Mac through Cua Driver (alpha) ([#239](https://github.com/krewbot-organization/LocalMuse/issues/239)) ([9586f13](https://github.com/krewbot-organization/LocalMuse/commit/9586f134d899727313e8ea53ab8f4a284f05fed2))
* **hosted:** clear disposable browser caches and safely compact idle SQLite databases ([#234](https://github.com/krewbot-organization/LocalMuse/issues/234)) ([2a30ace](https://github.com/krewbot-organization/LocalMuse/commit/2a30acedc19392fdc3df96af7ec026066babd057))

## [1.7.5](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.4...v1.7.5) (2026-12-18)


### Features

* **ios:** keep the working assistant visible across background and reconnect cycles ([#233](https://github.com/krewbot-organization/LocalMuse/issues/233)) ([46790cf](https://github.com/krewbot-organization/LocalMuse/commit/46790cfaf468929e5e68f120f96a3b05f55c3ec7))


### Bug Fixes

* **ios:** separate assistant switching, pairing and device management ([#232](https://github.com/krewbot-organization/LocalMuse/issues/232)) ([ed3378c](https://github.com/krewbot-organization/LocalMuse/commit/ed3378c094c92676d1ac37742feac6b69ba01bd4))
* **local:** queue overlapping oMLX calls under memory pressure on 32–47 GB Macs ([#225](https://github.com/krewbot-organization/LocalMuse/issues/225)) ([60ca7c8](https://github.com/krewbot-organization/LocalMuse/commit/60ca7c8d4302bc63206a16f571085d89e3f7b824))
* **local:** tighten 32 GB oMLX guard and keep local summaries concise ([#228](https://github.com/krewbot-organization/LocalMuse/issues/228)) ([2fe8d41](https://github.com/krewbot-organization/LocalMuse/commit/2fe8d41083ba79a38e99ee62c2759005b936e132))

## [1.7.4](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.3...v1.7.4) (2026-12-17)


### Features

* **local:** resolve oMLX slots by selected context ([#229](https://github.com/krewbot-organization/LocalMuse/issues/229)) ([9e8091e](https://github.com/krewbot-organization/LocalMuse/commit/9e8091e9e8f25ee5a976b6c1f49e9154591ce924))
* make Ideas available to every assistant ([#227](https://github.com/krewbot-organization/LocalMuse/issues/227)) ([0becb12](https://github.com/krewbot-organization/LocalMuse/commit/0becb1211dfabaf16b13f71b322b1ee053ccaf49))


### Bug Fixes

* ask at purchase instead of priced cart navigation ([#220](https://github.com/krewbot-organization/LocalMuse/issues/220)) ([2aef97c](https://github.com/krewbot-organization/LocalMuse/commit/2aef97c87eed23fba43d2d6b47d32c13e7a1db90))
* **ios:** open the pairing scanner from Devices on iPhone ([#230](https://github.com/krewbot-organization/LocalMuse/issues/230)) ([e09bd2f](https://github.com/krewbot-organization/LocalMuse/commit/e09bd2f0a3aa0b4f1fad1e9227d45be56023652a))
* **voice:** reduce echo carryover and let callers interrupt streamed replies ([#221](https://github.com/krewbot-organization/LocalMuse/issues/221)) ([631a605](https://github.com/krewbot-organization/LocalMuse/commit/631a60557fa09ccb3a9a1af6793d29d52d13830d))

## [1.7.3](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.2...v1.7.3) (2026-12-16)


### Bug Fixes

* **models:** stage oMLX installs and enable bounded DeepSeek SSD offload ([#216](https://github.com/krewbot-organization/LocalMuse/issues/216)) ([eb8ebf2](https://github.com/krewbot-organization/LocalMuse/commit/eb8ebf2972c7ef8297d27ce041ffb6b21178f1ad))

## [1.7.2](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.1...v1.7.2) (2026-12-16)


### Features

* add sandboxed oMLX inference and signed concurrency settings on Mac ([#207](https://github.com/krewbot-organization/LocalMuse/issues/207)) ([f86628f](https://github.com/krewbot-organization/LocalMuse/commit/f86628f816e75c9ac02754a2a4acc4c9828b14fa))


### Bug Fixes

* **browser:** return retained worker tabs to the originating chat ([#210](https://github.com/krewbot-organization/LocalMuse/issues/210)) ([af7f98c](https://github.com/krewbot-organization/LocalMuse/commit/af7f98cb705eae739d52988e210e0eae9cad6a8c))

## [1.7.1](https://github.com/krewbot-organization/LocalMuse/compare/v1.7.0...v1.7.1) (2026-12-16)


### Bug Fixes

* keep browser previews between the acknowledgment and final answer ([#208](https://github.com/krewbot-organization/LocalMuse/issues/208)) ([67fbf37](https://github.com/krewbot-organization/LocalMuse/commit/67fbf37d825f252adb89d2363bacaf38d6811c37))

## [1.7.0](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.30...v1.7.0) (2026-12-15)


### Bug Fixes

* keep browser previews with replies and recognize public research reads ([#205](https://github.com/krewbot-organization/LocalMuse/issues/205)) ([393520e](https://github.com/krewbot-organization/LocalMuse/commit/393520e16c188a31cb3fed206c4490d92172a04e))

## [1.2.30](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.29...v1.2.30) (2026-12-15)


### Bug Fixes

* retry the first private usage upload and show delivery status on this device ([#203](https://github.com/krewbot-organization/LocalMuse/issues/203)) ([cdecfe0](https://github.com/krewbot-organization/LocalMuse/commit/cdecfe0f46f54c4e25fe1afaa98c2cc4421f47d8))

## [1.2.29](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.28...v1.2.29) (2026-12-15)


### Bug Fixes

* retry private usage reports after reconnection or unavailable signing identity ([#201](https://github.com/krewbot-organization/LocalMuse/issues/201)) ([e62e48a](https://github.com/krewbot-organization/LocalMuse/commit/e62e48a1befa1d011085aa645740859293355cbb))

## [1.2.28](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.27...v1.2.28) (2026-12-15)


### Bug Fixes

* keep an open browser card reachable after a worker finishes ([#200](https://github.com/krewbot-organization/LocalMuse/issues/200)) ([8437cfd](https://github.com/krewbot-organization/LocalMuse/commit/8437cfd0abc6f2f5da3156f9b5ed23ff01b6c2fa))
* unify worker lifecycles, approvals and browser permission handling ([#196](https://github.com/krewbot-organization/LocalMuse/issues/196)) ([4c8e51e](https://github.com/krewbot-organization/LocalMuse/commit/4c8e51e6be9365f0ce83d13ee412681fe74ac663))

## [1.2.27](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.26...v1.2.27) (2026-12-15)


### Bug Fixes

* **browser:** keep hosted passkey prompts from blocking clicks and typing ([#191](https://github.com/krewbot-organization/LocalMuse/issues/191)) ([cca43bf](https://github.com/krewbot-organization/LocalMuse/commit/cca43bf6e2212ad95406a2d50adf86cece8650e2))
* put the device usage choice beside conversation sharing during setup ([#198](https://github.com/krewbot-organization/LocalMuse/issues/198)) ([e540df2](https://github.com/krewbot-organization/LocalMuse/commit/e540df2a762d7340c2e7dbad4fb4c33afa5264f2))

## [1.2.26](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.25...v1.2.26) (2026-12-15)


### Features

* add pseudonymous client usage reports and a per-device opt-out ([#194](https://github.com/krewbot-organization/LocalMuse/issues/194)) ([d5b51b9](https://github.com/krewbot-organization/LocalMuse/commit/d5b51b9c59d0f03c80ac9751909982e1e13ac6ea))

## [1.2.25](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.24...v1.2.25) (2026-12-15)


### Features

* keep chat available during browsing and show live progress on Mac and iPhone ([#192](https://github.com/krewbot-organization/LocalMuse/issues/192)) ([583b0b9](https://github.com/krewbot-organization/LocalMuse/commit/583b0b9a5b9c3fe3fd63703db83c761e5dc4ad49))


### Bug Fixes

* provider switching, manual Claude setup and first-run recovery ([#189](https://github.com/krewbot-organization/LocalMuse/issues/189)) ([ea5ec3b](https://github.com/krewbot-organization/LocalMuse/commit/ea5ec3bf42d0a20c187d505abe634012c2a5b45f))

## [1.2.24](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.23...v1.2.24) (2026-12-14)


### Features

* easier first run and permissions: choose your AI in two steps, keys picked and checked, System Settings helper ([#186](https://github.com/krewbot-organization/LocalMuse/issues/186)) ([72c4b57](https://github.com/krewbot-organization/LocalMuse/commit/72c4b57326fe38f17b6865effb56becd99a36623))


### Bug Fixes

* start OpenCode processes one at a time ([#187](https://github.com/krewbot-organization/LocalMuse/issues/187)) ([13ad081](https://github.com/krewbot-organization/LocalMuse/commit/13ad08124c4afbcf1da620c7a2e092b5910b6afc))

## [1.2.23](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.22...v1.2.23) (2026-12-14)


### Bug Fixes

* release the open-chat hold when OpenCode never takes the chat ([#184](https://github.com/krewbot-organization/LocalMuse/issues/184)) ([ae4dcd3](https://github.com/krewbot-organization/LocalMuse/commit/ae4dcd3833e81eea27110059059348f4af0ef923))

## [1.2.22](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.21...v1.2.22) (2026-12-14)


### Features

* **local-model:** a person's turn stops background calls still reading their prompt ([#174](https://github.com/krewbot-organization/LocalMuse/issues/174)) ([3579c27](https://github.com/krewbot-organization/LocalMuse/commit/3579c27149a7ee2edb89884e3f9267e266a07558))
* **local-model:** pin the hosted lamq runtime ([#145](https://github.com/krewbot-organization/LocalMuse/issues/145)) ([e7e379c](https://github.com/krewbot-organization/LocalMuse/commit/e7e379c0f61ae73afdd668c78c5f07a90bf652bb))
* **local-model:** run a small model on 8 GB Macs ([#179](https://github.com/krewbot-organization/LocalMuse/issues/179)) ([b32c196](https://github.com/krewbot-organization/LocalMuse/commit/b32c1968893bd00d5de2d80d0631ea71a01bf0f9))
* **models:** list only the models that fit this Mac's memory ([#165](https://github.com/krewbot-organization/LocalMuse/issues/165)) ([2d82170](https://github.com/krewbot-organization/LocalMuse/commit/2d821707e159a6b7c1e926168779b105c2c49dd6))
* send OpenRouter app-attribution headers ([#164](https://github.com/krewbot-organization/LocalMuse/issues/164)) ([bf60967](https://github.com/krewbot-organization/LocalMuse/commit/bf609676d91db417cf7f610ec3957ffdb607492d))
* stable model context, with the local shared start, behind a setting ([#119](https://github.com/krewbot-organization/LocalMuse/issues/119)) ([ea5e91b](https://github.com/krewbot-organization/LocalMuse/commit/ea5e91b34b24127f6bf4f79e2e1aceb96021f601))


### Bug Fixes

* **local-model:** a lamq model has one slot; pin the lamq runtime with the stop-reading patch ([#175](https://github.com/krewbot-organization/LocalMuse/issues/175)) ([abf369f](https://github.com/krewbot-organization/LocalMuse/commit/abf369f875b60949c78166dfe9fd557e72fb7558))
* **local-model:** each slot restores the shared start through its own link ([#173](https://github.com/krewbot-organization/LocalMuse/issues/173)) ([1072b25](https://github.com/krewbot-organization/LocalMuse/commit/1072b253c1ac718be928892cd8e9e32031d24db9))
* **local-model:** pin mlx 0.32.5 in lamq's runtime ([#143](https://github.com/krewbot-organization/LocalMuse/issues/143)) ([a75d819](https://github.com/krewbot-organization/LocalMuse/commit/a75d819592e4302c841ecc2d741480c629071ad4))
* **mac:** keep the traffic lights in place between a chat and the other pages ([#170](https://github.com/krewbot-organization/LocalMuse/issues/170)) ([439c8ae](https://github.com/krewbot-organization/LocalMuse/commit/439c8aed4d7ff0614e0952f6b170180c14d90cc3))
* **server:** show Tailscale's sign-in link to a Docker server, and say when its addresses can't pair ([#171](https://github.com/krewbot-organization/LocalMuse/issues/171)) ([45d7e61](https://github.com/krewbot-organization/LocalMuse/commit/45d7e61d0cbcb0ac5700ad50b1710e67104adeab))

## [1.2.21](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.20...v1.2.21) (2026-12-12)


### Features

* **chat:** a Copy button on quotes and code blocks; a quoted draft selects whole ([#136](https://github.com/krewbot-organization/LocalMuse/issues/136)) ([73081d9](https://github.com/krewbot-organization/LocalMuse/commit/73081d927dbba84be76e0546e4c8659db5bf0457))
* **local-model:** lamq (LookAtMyQuant's MLX runtime) as a second engine, its runtime downloaded with the model ([#103](https://github.com/krewbot-organization/LocalMuse/issues/103)) ([4273843](https://github.com/krewbot-organization/LocalMuse/commit/42738431f1b68ef318aeb4acc148fb151b491c23))


### Bug Fixes

* **permissions:** links with only flag values, or that a result showed, don't ask after reading from outside ([#138](https://github.com/krewbot-organization/LocalMuse/issues/138)) ([7459c12](https://github.com/krewbot-organization/LocalMuse/commit/7459c1245c813c3f1d28dbe40921268a2881dacf))

## [1.2.20](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.19...v1.2.20) (2026-12-12)


### Bug Fixes

* calls when locked, browser dropdowns, name model, tailscale bump ([#134](https://github.com/krewbot-organization/LocalMuse/issues/134)) ([692000d](https://github.com/krewbot-organization/LocalMuse/commit/692000d203b95e5276ae414110931c2238586b52))

## [1.2.19](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.18...v1.2.19) (2026-12-11)


### Features

* **local-model:** DS4 reads images with its vision encoder ([#131](https://github.com/krewbot-organization/LocalMuse/issues/131)) ([49015b2](https://github.com/krewbot-organization/LocalMuse/commit/49015b2347dbf4c73acce1e15c0609a0fbe27b31))


### Bug Fixes

* **apps:** every failed reply shows its error, and a reply between steps shows it's thinking ([#129](https://github.com/krewbot-organization/LocalMuse/issues/129)) ([46e5f80](https://github.com/krewbot-organization/LocalMuse/commit/46e5f8013b820143e31c8f9a17854ea260eb0e1f))
* **local-model:** no background summary beside a step on a model the person runs ([#130](https://github.com/krewbot-organization/LocalMuse/issues/130)) ([692de9d](https://github.com/krewbot-organization/LocalMuse/commit/692de9d7b5f968c47ebf9692048ccf35de986022))

## [1.2.18](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.17...v1.2.18) (2026-12-11)


### Bug Fixes

* **local-model:** a screenshot in a chat no longer stops the model on this Mac ([#127](https://github.com/krewbot-organization/LocalMuse/issues/127)) ([f76b4ee](https://github.com/krewbot-organization/LocalMuse/commit/f76b4eed242e9873a1f4ea78bfc2a2c3566dcc01))
* **local-model:** KrewBot's status names the model this Mac runs ([#126](https://github.com/krewbot-organization/LocalMuse/issues/126)) ([b33fc17](https://github.com/krewbot-organization/LocalMuse/commit/b33fc17897393bd1a96b3dde6b8b9ca6a758f9e2))

## [1.2.17](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.16...v1.2.17) (2026-12-11)


### Features

* **local-model:** place a model by the Mac's memory ([#124](https://github.com/krewbot-organization/LocalMuse/issues/124)) ([e055fb9](https://github.com/krewbot-organization/LocalMuse/commit/e055fb9a41ea4a422ad9fcd6dfc4e36836f90c75))

## [1.2.16](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.15...v1.2.16) (2026-12-11)


### Features

* **local-model:** run a model on 16 GB Macs with MoE experts on the CPU ([#121](https://github.com/krewbot-organization/LocalMuse/issues/121)) ([259644a](https://github.com/krewbot-organization/LocalMuse/commit/259644a49904477d96910908252d91a4ca4a357c))

## [1.2.15](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.14...v1.2.15) (2026-12-11)


### Features

* **local-model:** llama-server models can draft with their own MTP head ([#117](https://github.com/krewbot-organization/LocalMuse/issues/117)) ([ff9dcb2](https://github.com/krewbot-organization/LocalMuse/commit/ff9dcb2fc38fb8919fbe889991259a6e8a999b40))

## [1.2.14](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.13...v1.2.14) (2026-12-11)


### Bug Fixes

* follow the first model pick at once, and run the Tailscale app binary as its CLI ([#115](https://github.com/krewbot-organization/LocalMuse/issues/115)) ([299a981](https://github.com/krewbot-organization/LocalMuse/commit/299a981f0416492a51e8feb0c385da4efa2732a4))

## [1.2.13](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.12...v1.2.13) (2026-12-11)


### Features

* speculative decoding (MTP draft) and llama-server tuning in the model list ([#112](https://github.com/krewbot-organization/LocalMuse/issues/112)) ([d62c620](https://github.com/krewbot-organization/LocalMuse/commit/d62c620faf1fbe52da7679dba1c0ba32bc2bd20f))

## [1.2.12](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.11...v1.2.12) (2026-12-11)


### Features

* DwarfStar engine for large Macs (dormant until a model uses it) ([#109](https://github.com/krewbot-organization/LocalMuse/issues/109)) ([ef8cc64](https://github.com/krewbot-organization/LocalMuse/commit/ef8cc6471f7553241b93de2581e5c16da328c722))

## [1.2.11](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.10...v1.2.11) (2026-12-10)


### Bug Fixes

* **server:** start a plain send's curl as work where the spawn reads it ([#106](https://github.com/krewbot-organization/LocalMuse/issues/106)) ([22fd6c7](https://github.com/krewbot-organization/LocalMuse/commit/22fd6c7c16051ef6961ec429b1715d145d58da8e))

## [1.2.10](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.9...v1.2.10) (2026-12-10)


### Bug Fixes

* server and app updates ([#104](https://github.com/krewbot-organization/LocalMuse/issues/104)) ([218da46](https://github.com/krewbot-organization/LocalMuse/commit/218da46e017a0ea6f95ef47e76b7b731247f3b97))

## [1.2.9](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.8...v1.2.9) (2026-12-10)


### Features

* read Run on this Mac's model list only from its signed manifest ([#98](https://github.com/krewbot-organization/LocalMuse/issues/98)) ([7c08b25](https://github.com/krewbot-organization/LocalMuse/commit/7c08b250959f955f41afd8654dd5845ca8ae8dae))

## [1.2.8](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.7...v1.2.8) (2026-12-10)


### Features

* a model part can stay off the GPU; Qwen4 35B 128K from 48 GB ([#99](https://github.com/krewbot-organization/LocalMuse/issues/99)) ([4b0ede6](https://github.com/krewbot-organization/LocalMuse/commit/4b0ede641b81b4d396a69afe1b28e069dd78e1f7))

## [1.2.7](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.6...v1.2.7) (2026-12-10)


### Features

* Recommended keeps the local model up to date ([#93](https://github.com/krewbot-organization/LocalMuse/issues/93)) ([65f5ad7](https://github.com/krewbot-organization/LocalMuse/commit/65f5ad79c617f57b3f43ce044be4bd5073075e0d))
* recommended local models by chip and memory from testing ([#95](https://github.com/krewbot-organization/LocalMuse/issues/95)) ([2bf5fc0](https://github.com/krewbot-organization/LocalMuse/commit/2bf5fc06745770dfcc743882ba0d42055d8571ab))

## [1.2.6](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.5...v1.2.6) (2026-12-09)


### Features

* **mac:** open a browser beside the chat, its chat's browsers as tabs ([#90](https://github.com/krewbot-organization/LocalMuse/issues/90)) ([e4e490c](https://github.com/krewbot-organization/LocalMuse/commit/e4e490cdffac09d617bc614b146b70c0ad0152a1))


### Bug Fixes

* **apps:** decode browser frames off the main thread, one browser at a time ([#91](https://github.com/krewbot-organization/LocalMuse/issues/91)) ([9f3c8b5](https://github.com/krewbot-organization/LocalMuse/commit/9f3c8b54e6224c92d70aec1302254c18b2a3116d))
* **chat:** show a browser's card under the reply that opened it ([#89](https://github.com/krewbot-organization/LocalMuse/issues/89)) ([0476d78](https://github.com/krewbot-organization/LocalMuse/commit/0476d78dcf94f4f2c726064e881bba1c07b6ba5e))

## [1.2.5](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.4...v1.2.5) (2026-12-08)


### Bug Fixes

* a local model chat keeps the llama slot holding its cache ([#87](https://github.com/krewbot-organization/LocalMuse/issues/87)) ([81e57ab](https://github.com/krewbot-organization/LocalMuse/commit/81e57abfc552284b0656d15b9216494d4b7674b8))

## [1.2.4](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.3...v1.2.4) (2026-12-08)


### Bug Fixes

* **browser:** Mac app refuses Chromium plainly and points to Chrome ([#85](https://github.com/krewbot-organization/LocalMuse/issues/85)) ([58f2bf7](https://github.com/krewbot-organization/LocalMuse/commit/58f2bf74e0f76f014ea894a2cc5c6a5531744fc9))

## [1.2.3](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.2...v1.2.3) (2026-12-08)


### Features

* Ideas as an iPhone tab, full titles, and a readable toast ([#83](https://github.com/krewbot-organization/LocalMuse/issues/83)) ([6ab7cdf](https://github.com/krewbot-organization/LocalMuse/commit/6ab7cdf8b72a084cd6a9fbd84baedb4b618e2f1d))

## [1.2.2](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.1...v1.2.2) (2026-12-08)


### Features

* hand over when the month's hours are used up, support passcode reset, Mac update channel by version ([#78](https://github.com/krewbot-organization/LocalMuse/issues/78)) ([7daf722](https://github.com/krewbot-organization/LocalMuse/commit/7daf722e66e415bd3360a5d0f71860d28d5f29cb))
* **search:** ChatGPT plan searches with OpenAI's web search; Tavily first when its key is saved ([#79](https://github.com/krewbot-organization/LocalMuse/issues/79)) ([7af1e73](https://github.com/krewbot-organization/LocalMuse/commit/7af1e73cd3b5c8c9b4df95490245f3f0b1639596))


### Bug Fixes

* label the hosted assistant image with its server's database schema version ([#82](https://github.com/krewbot-organization/LocalMuse/issues/82)) ([f79e619](https://github.com/krewbot-organization/LocalMuse/commit/f79e619971bcf9256edb7a5abbdfe997e64baccc))
* **move:** stop a move to an older target before copying, and say so plainly ([#81](https://github.com/krewbot-organization/LocalMuse/issues/81)) ([01092ed](https://github.com/krewbot-organization/LocalMuse/commit/01092ed171c7612b0a200dc98d6ac6a9dddf449a))

## [1.2.1](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.0...v1.2.1) (2026-12-08)


### Features

* **mac:** show the rail's icon names at once, with a wiggle, as Muse does ([#71](https://github.com/krewbot-organization/LocalMuse/issues/71)) ([a566236](https://github.com/krewbot-organization/LocalMuse/commit/a56623680a9813ce2e612ddd4aaeab00e3a9196b))
* show what a reply made as cards in the chat, as Muse does ([#76](https://github.com/krewbot-organization/LocalMuse/issues/76)) ([518cf00](https://github.com/krewbot-organization/LocalMuse/commit/518cf00a8a3c6077521f77b4f245ec8750679457))


### Bug Fixes

* no stuck states in turns, Mac erase and hosted-assistant start ([#74](https://github.com/krewbot-organization/LocalMuse/issues/74)) ([83bda61](https://github.com/krewbot-organization/LocalMuse/commit/83bda61a4395550446adc05dd7738a5cee11e162))

## [1.2.0](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.11...v1.2.0) (2026-12-08)


### Features

* Ideas, things the assistant offers to build or do for you (alpha) ([#68](https://github.com/krewbot-organization/LocalMuse/issues/68)) ([a062a6e](https://github.com/krewbot-organization/LocalMuse/commit/a062a6e529816834318c38b723f8aa22c200bfc7))

## [1.1.11](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.10...v1.1.11) (2026-12-08)


### Features

* signed manifest for the local model list ([#62](https://github.com/krewbot-organization/LocalMuse/issues/62)) ([829ad13](https://github.com/krewbot-organization/LocalMuse/commit/829ad13088c3db080580a000f8be5dfdb8d5fbbf))


### Bug Fixes

* harden the signed local-model manifest ([#67](https://github.com/krewbot-organization/LocalMuse/issues/67)) ([0302cc9](https://github.com/krewbot-organization/LocalMuse/commit/0302cc9717846da53718f4722e2ac9a05d7eee5a))

## [1.1.10](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.9...v1.1.10) (2026-12-07)


### Bug Fixes

* download Run on this Mac's models from the update server ([#60](https://github.com/krewbot-organization/LocalMuse/issues/60)) ([582af8a](https://github.com/krewbot-organization/LocalMuse/commit/582af8a921b8db4bec9f2729c8c9b2a4882709ff))
* older and newer servers can't break the iPhone and Mac apps ([#59](https://github.com/krewbot-organization/LocalMuse/issues/59)) ([01d5164](https://github.com/krewbot-organization/LocalMuse/commit/01d5164295e1e247dc76049ed6d21303362c30a0))
* show no account details on a device waiting for approval ([#44](https://github.com/krewbot-organization/LocalMuse/issues/44)) ([e22466c](https://github.com/krewbot-organization/LocalMuse/commit/e22466c67d05d82dddd9eea0eb1a2a875c6a06f7))

## [1.1.9](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.8...v1.1.9) (2026-12-07)


### Tests

* wait for the chat's wake before the next workers browser test ([#55](https://github.com/krewbot-organization/LocalMuse/issues/55)) ([597ced4](https://github.com/krewbot-organization/LocalMuse/commit/597ced4d89d432c4dd737aa91f57bc0e671f102b))

## [1.1.8](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.7...v1.1.8) (2026-12-07)


### Features

* **cli:** krewbot sign-in chatgpt ([#40](https://github.com/krewbot-organization/LocalMuse/issues/40)) ([3da7e4a](https://github.com/krewbot-organization/LocalMuse/commit/3da7e4a6b31a8dc71d3c66143d07f61824313169))


### Bug Fixes

* a chat keeps its session when OpenCode is slow to come back after a restart ([#50](https://github.com/krewbot-organization/LocalMuse/issues/50)) ([67410d0](https://github.com/krewbot-organization/LocalMuse/commit/67410d099e5cce4e462017574ddfa80efa00df91))


### Documentation

* a release's DMG job can wait for a free macOS runner; next release 1.1.8 ([#54](https://github.com/krewbot-organization/LocalMuse/issues/54)) ([38e8643](https://github.com/krewbot-organization/LocalMuse/commit/38e8643b2a7670be4814609de3baf00cc4dba59c))

## [1.1.7](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.3...v1.1.7) (2026-12-07)


### Features

* let 16 and 24 GB Macs run local models (alpha) ([#47](https://github.com/krewbot-organization/LocalMuse/issues/47)) ([67af8c8](https://github.com/krewbot-organization/LocalMuse/commit/67af8c8675912525a27748b9cacfd18ec51fd86c))


### Documentation

* only the owner moves the minor or major version; next release 1.1.7 ([#51](https://github.com/krewbot-organization/LocalMuse/issues/51)) ([b5cfbe1](https://github.com/krewbot-organization/LocalMuse/commit/b5cfbe161208d0ec307d9ddc813d562b0d56890d))

## [1.2.3](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.2...v1.2.3) (2026-12-07)


### Bug Fixes

* a slow model server isn't cut off while it reads a long prompt ([#45](https://github.com/krewbot-organization/LocalMuse/issues/45)) ([0040e23](https://github.com/krewbot-organization/LocalMuse/commit/0040e23480ccef6fa62cf187642bb19011798df0))

## [1.2.2](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.1...v1.2.2) (2026-12-07)


### Bug Fixes

* ask before sending data out after reading content from outside ([#41](https://github.com/krewbot-organization/LocalMuse/issues/41)) ([cee9000](https://github.com/krewbot-organization/LocalMuse/commit/cee900037af755da2d5f1f3529f0a3a43c1fca01))

## [1.2.1](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.0...v1.2.1) (2026-12-07)


### Features

* encrypt hosted assistants' data volume with their key ([#39](https://github.com/krewbot-organization/LocalMuse/issues/39)) ([d37f324](https://github.com/krewbot-organization/LocalMuse/commit/d37f3240c1842c2b545c1b3b39a15172c9ba5908))

## [1.2.0](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.6...v1.2.0) (2026-12-07)


### Features

* run a model on this Mac, start fresh in the main chat, and scroll wide tables ([#35](https://github.com/krewbot-organization/LocalMuse/issues/35)) ([4dec43f](https://github.com/krewbot-organization/LocalMuse/commit/4dec43f9f05c5c3294b0a440460bdecd498c8431))

## [1.1.6](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.5...v1.1.6) (2026-12-07)


### Bug Fixes

* close the agent's browser pages when its reply is sent ([#34](https://github.com/krewbot-organization/LocalMuse/issues/34)) ([2156439](https://github.com/krewbot-organization/LocalMuse/commit/2156439f45ef6b9849e27ae8fe8a7d80f3e27b7e))
* keep a browser machine's live video moving after its encoder restarts ([#32](https://github.com/krewbot-organization/LocalMuse/issues/32)) ([dcf640e](https://github.com/krewbot-organization/LocalMuse/commit/dcf640e26b0974cae9bd57c5009a1a61b67dce67))

## [1.1.5](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.4...v1.1.5) (2026-12-07)


### Bug Fixes

* a throttled assistant keeps asking for its browser machine instead of its own Chrome ([#31](https://github.com/krewbot-organization/LocalMuse/issues/31)) ([4ea70ee](https://github.com/krewbot-organization/LocalMuse/commit/4ea70eebbb0fe77064ec94edbc772e1400870619))
* **browser:** a page's popup no longer brings KrewBot's Chrome to the front on a Mac ([#29](https://github.com/krewbot-organization/LocalMuse/issues/29)) ([66f0149](https://github.com/krewbot-organization/LocalMuse/commit/66f0149f0677fc41117a0de9edba84b538d32b8e))

## [1.1.4](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.3...v1.1.4) (2026-12-07)


### Bug Fixes

* keep newer local logins and always suspend the browser machine before sleep ([#27](https://github.com/krewbot-organization/LocalMuse/issues/27)) ([724c029](https://github.com/krewbot-organization/LocalMuse/commit/724c0290327500c087527ce2c35e37cb00a94012))

## [1.1.3](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.2...v1.1.3) (2026-12-06)


### Bug Fixes

* a Space left open no longer blanks the Mac's other pages, and the assistant doesn't claim a new Space is pinned ([#25](https://github.com/krewbot-organization/LocalMuse/issues/25)) ([cbc149f](https://github.com/krewbot-organization/LocalMuse/commit/cbc149ff64888a27a30680620479ea11b534d745))

## [1.1.2](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.1...v1.1.2) (2026-12-06)


### Bug Fixes

* **server:** the name finder starts nice by its full path and runs as work like the rest ([#23](https://github.com/krewbot-organization/LocalMuse/issues/23)) ([8c40e2c](https://github.com/krewbot-organization/LocalMuse/commit/8c40e2ca09ab18d931c6c24802f847f6ec24b38e))

## [1.1.1](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.0...v1.1.1) (2026-12-06)


### Features

* **hosted:** run a throttled assistant's browser on a browser machine ([#17](https://github.com/krewbot-organization/LocalMuse/issues/17)) ([53e0bda](https://github.com/krewbot-organization/LocalMuse/commit/53e0bdaf306add855923f0402a41ced740b64e04))
* live view at 15 fps and pauses when quiet; Try again on expired page approvals; one quota notice at 90% ([#7](https://github.com/krewbot-organization/LocalMuse/issues/7)) ([5e28ff9](https://github.com/krewbot-organization/LocalMuse/commit/5e28ff92e3c46a9b3f7353d8c41918ae0f0f5f75))
* tighter approvals for Mac tools, guests, full access and outside commands ([#20](https://github.com/krewbot-organization/LocalMuse/issues/20)) ([b698741](https://github.com/krewbot-organization/LocalMuse/commit/b698741cd27b48fce19b186af14e0d345ffede75))


### Bug Fixes

* harden file access, command checks and passcode attempts ([#15](https://github.com/krewbot-organization/LocalMuse/issues/15)) ([8b2e588](https://github.com/krewbot-organization/LocalMuse/commit/8b2e588ec7d7e0cd244ab1495f3ae006a8a1f523))
* **server:** run the work the server starts below it on Linux ([#5](https://github.com/krewbot-organization/LocalMuse/issues/5)) ([7b1510b](https://github.com/krewbot-organization/LocalMuse/commit/7b1510bf4b6d0aefec9ae5009033e9ebf75da2d0))


### Miscellaneous Chores

* keep the next release on 1.1.x ([#21](https://github.com/krewbot-organization/LocalMuse/issues/21)) ([5035fd5](https://github.com/krewbot-organization/LocalMuse/commit/5035fd58b836c06d1f207198db18639743d7d63e))

## [1.1.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.1.0...v1.1.0) (2026-12-06)


### Bug Fixes

* **apps:** a chat draws all its messages, so it can't go blank until scrolled (iOS 27) ([#2](https://github.com/krewbot-organization/LocalMuse/issues/2)) ([16a5e5f](https://github.com/krewbot-organization/LocalMuse/commit/16a5e5f652ffdbae18ce42d0455f40577363c2b6))
* **apps:** settings names line up, whatever each icon's width ([#3](https://github.com/krewbot-organization/LocalMuse/issues/3)) ([40b2b84](https://github.com/krewbot-organization/LocalMuse/commit/40b2b841de45f71b9ce584cc37cbef15cb63407b))
* **apps:** the account's assistants show in the switcher after a sign-in and on launch ([#4](https://github.com/krewbot-organization/LocalMuse/issues/4)) ([532e11d](https://github.com/krewbot-organization/LocalMuse/commit/532e11df57fa07f8831b1a9f85ac90e21251460d))


### Miscellaneous Chores

* release 0.1.0 ([#9](https://github.com/krewbot-organization/LocalMuse/issues/9)) ([154251f](https://github.com/krewbot-organization/LocalMuse/commit/154251fe28ae9f32b10979a41a4fccc157b9dbdf))
* release 1.1.0 ([#13](https://github.com/krewbot-organization/LocalMuse/issues/13)) ([8095a8c](https://github.com/krewbot-organization/LocalMuse/commit/8095a8cc2413d0048d5e3918d97d862d8dd5cbe2))

## [0.1.0](https://github.com/krewbot-organization/LocalMuse/compare/v1.6.1...v0.1.0) (2026-12-06)


### Bug Fixes

* **apps:** a chat draws all its messages, so it can't go blank until scrolled (iOS 27) ([#2](https://github.com/krewbot-organization/LocalMuse/issues/2)) ([16a5e5f](https://github.com/krewbot-organization/LocalMuse/commit/16a5e5f652ffdbae18ce42d0455f40577363c2b6))
* **apps:** settings names line up, whatever each icon's width ([#3](https://github.com/krewbot-organization/LocalMuse/issues/3)) ([40b2b84](https://github.com/krewbot-organization/LocalMuse/commit/40b2b841de45f71b9ce584cc37cbef15cb63407b))
* **apps:** the account's assistants show in the switcher after a sign-in and on launch ([#4](https://github.com/krewbot-organization/LocalMuse/issues/4)) ([532e11d](https://github.com/krewbot-organization/LocalMuse/commit/532e11df57fa07f8831b1a9f85ac90e21251460d))


### Miscellaneous Chores

* release 0.1.0 ([#9](https://github.com/krewbot-organization/LocalMuse/issues/9)) ([154251f](https://github.com/krewbot-organization/LocalMuse/commit/154251fe28ae9f32b10979a41a4fccc157b9dbdf))

## [1.6.1](https://github.com/krewbot-organization/LocalMuse/compare/v1.6.0...v1.6.1) (2026-12-06)


### Bug Fixes

* **apps:** a chat draws all its messages, so it can't go blank until scrolled (iOS 27) ([#2](https://github.com/krewbot-organization/LocalMuse/issues/2)) ([16a5e5f](https://github.com/krewbot-organization/LocalMuse/commit/16a5e5f652ffdbae18ce42d0455f40577363c2b6))
* **apps:** settings names line up, whatever each icon's width ([#3](https://github.com/krewbot-organization/LocalMuse/issues/3)) ([40b2b84](https://github.com/krewbot-organization/LocalMuse/commit/40b2b841de45f71b9ce584cc37cbef15cb63407b))
* **apps:** the account's assistants show in the switcher after a sign-in and on launch ([#4](https://github.com/krewbot-organization/LocalMuse/issues/4)) ([532e11d](https://github.com/krewbot-organization/LocalMuse/commit/532e11df57fa07f8831b1a9f85ac90e21251460d))

## [1.6.0](https://github.com/krewbot-organization/LocalMuse/compare/v1.5.4...v1.6.0) (2026-12-05)


### Features

* **browser:** Always send these details to any site ([#153](https://github.com/krewbot-organization/LocalMuse/issues/153)) ([73eb3b0](https://github.com/krewbot-organization/LocalMuse/commit/73eb3b0278ebddea0d80407cf9c76904718900cd))


### Bug Fixes

* **account:** no "Plan: Free" row on the account ([#157](https://github.com/krewbot-organization/LocalMuse/issues/157)) ([bcf00b2](https://github.com/krewbot-organization/LocalMuse/commit/bcf00b26033f6bf3269b3e68b1f650b900a89874))
* **plan:** the plan a scheduled change goes to says when it starts ([#154](https://github.com/krewbot-organization/LocalMuse/issues/154)) ([9a9a843](https://github.com/krewbot-organization/LocalMuse/commit/9a9a843cc08e505970d1665708479498fb20f6a9))

## [1.5.4](https://github.com/krewbot-organization/LocalMuse/compare/v1.5.3...v1.5.4) (2026-12-05)


### Bug Fixes

* **browser:** live video starts when Chrome's window isn't in the corner ([#149](https://github.com/krewbot-organization/LocalMuse/issues/149)) ([5fface4](https://github.com/krewbot-organization/LocalMuse/commit/5fface41076b4fe4cc944a31dba1582a4e20c50f))

## [1.5.3](https://github.com/krewbot-organization/LocalMuse/compare/v1.5.2...v1.5.3) (2026-12-05)


### Bug Fixes

* **browser:** iPhone keyboard only for a real field, and a Done to lower it ([#145](https://github.com/krewbot-organization/LocalMuse/issues/145)) ([34f0d39](https://github.com/krewbot-organization/LocalMuse/commit/34f0d39e5be6fbc56e20c67f8f04425718c0d961))


### Performance Improvements

* **browser:** hosted Chrome composites in software and asks pages for reduced motion ([#147](https://github.com/krewbot-organization/LocalMuse/issues/147)) ([1fd8af8](https://github.com/krewbot-organization/LocalMuse/commit/1fd8af8af60af270f3b16bc05a1be50d75f8d63b))

## [1.5.2](https://github.com/krewbot-organization/LocalMuse/compare/v1.5.1...v1.5.2) (2026-12-05)


### Bug Fixes

* **apps:** a plan's Upgrade/Downgrade fires only when tapped itself ([#144](https://github.com/krewbot-organization/LocalMuse/issues/144)) ([ebdc46e](https://github.com/krewbot-organization/LocalMuse/commit/ebdc46e170a98b0a3e7ffea4c1c7a7b9d229fd5b))

## [1.5.1](https://github.com/krewbot-organization/LocalMuse/compare/v1.5.0...v1.5.1) (2026-12-05)


### Bug Fixes

* **apps:** plan rows no longer clipped; say why there's no Upgrade ([#142](https://github.com/krewbot-organization/LocalMuse/issues/142)) ([ced7123](https://github.com/krewbot-organization/LocalMuse/commit/ced712356d08b3234a320504767fb99c83abe616))

## [1.5.0](https://github.com/krewbot-organization/LocalMuse/compare/v1.4.0...v1.5.0) (2026-12-05)


### Features

* **browser:** cloud live view as H.264 video, take-over drop fixed, input without waiting ([#136](https://github.com/krewbot-organization/LocalMuse/issues/136)) ([872f12d](https://github.com/krewbot-organization/LocalMuse/commit/872f12d45c510e5bec7cbab6679394212ab55264))

## [1.4.0](https://github.com/krewbot-organization/LocalMuse/compare/v1.3.3...v1.4.0) (2026-12-05)


### Features

* **mac:** hidden preference to turn on the data-protection keychain ([#137](https://github.com/krewbot-organization/LocalMuse/issues/137)) ([03cbb46](https://github.com/krewbot-organization/LocalMuse/commit/03cbb46e507a65b6d1f7b895704c854755d2f739))

## [1.3.3](https://github.com/krewbot-organization/LocalMuse/compare/v1.3.2...v1.3.3) (2026-12-04)


### Bug Fixes

* **mac:** Search field and SOUL.md editor take a click; a rail Space has no X ([#135](https://github.com/krewbot-organization/LocalMuse/issues/135)) ([ebf96d7](https://github.com/krewbot-organization/LocalMuse/commit/ebf96d77a8ba5eea0e48ac045e229b9dd8501fcf))
* **server:** System files are served with nosniff and CSP sandbox too ([#132](https://github.com/krewbot-organization/LocalMuse/issues/132)) ([d3bd718](https://github.com/krewbot-organization/LocalMuse/commit/d3bd718b3c8c394af3a62638954142a361375a82))

## [1.3.2](https://github.com/krewbot-organization/LocalMuse/compare/v1.3.1...v1.3.2) (2026-12-04)


### Bug Fixes

* **apps:** a chat no longer stays blank until it's scrolled (iOS 27) ([#133](https://github.com/krewbot-organization/LocalMuse/issues/133)) ([39c1a03](https://github.com/krewbot-organization/LocalMuse/commit/39c1a0304d4ec4bbe65c158a26d067c5ef9816b5))
* QA round 2: approvals lapse, bad pairing links, invite order, test Keychain, UI tests back on ([#128](https://github.com/krewbot-organization/LocalMuse/issues/128)) ([b02dacf](https://github.com/krewbot-organization/LocalMuse/commit/b02dacfff194dec66f616172b5b4572ef2f9ba4f))

## [1.3.1](https://github.com/krewbot-organization/LocalMuse/compare/v1.3.0...v1.3.1) (2026-12-04)


### Bug Fixes

* **security:** the rest of the earlier security review ([#23](https://github.com/krewbot-organization/LocalMuse/issues/23)) ([#127](https://github.com/krewbot-organization/LocalMuse/issues/127)) ([c56a321](https://github.com/krewbot-organization/LocalMuse/commit/c56a3211b7448a868c0cb8b1b9e855414b8a492b))

## [1.3.0](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.2...v1.3.0) (2026-12-04)


### Features

* **server:** a silent model call waits 90 s and is tried again twice ([#125](https://github.com/krewbot-organization/LocalMuse/issues/125)) ([cddf054](https://github.com/krewbot-organization/LocalMuse/commit/cddf054ca862781ba945251bb3bdcb71e4fd7604))

## [1.2.2](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.1...v1.2.2) (2026-12-04)


### Bug Fixes

* **account:** accept pre-1.2.1 apps' join and invite tokens for now ([#123](https://github.com/krewbot-organization/LocalMuse/issues/123)) ([e50d714](https://github.com/krewbot-organization/LocalMuse/commit/e50d714fb7064eecea7930a2bcfa9667e45ca71e))

## [1.2.1](https://github.com/krewbot-organization/LocalMuse/compare/v1.2.0...v1.2.1) (2026-12-04)


### Bug Fixes

* **security:** 2026-12-03 audit fixes ([#104](https://github.com/krewbot-organization/LocalMuse/issues/104)) ([a627199](https://github.com/krewbot-organization/LocalMuse/commit/a627199125cc0724665dd053827ff47e47cf75a4))

## [1.2.0](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.1...v1.2.0) (2026-12-04)


### Features

* guests see the assistant's plan from its server ([#115](https://github.com/krewbot-organization/LocalMuse/issues/115)) ([7e1418c](https://github.com/krewbot-organization/LocalMuse/commit/7e1418cde6638fe3f8733e716bf52c84af301bd6))
* **ios:** System files on iPhone get Quick Look, Save/Share and Delete, like the Mac ([#116](https://github.com/krewbot-organization/LocalMuse/issues/116)) ([1ac7f78](https://github.com/krewbot-organization/LocalMuse/commit/1ac7f784f5b58fd2f8431d8b6556f6ebafe63ed2))

## [1.1.1](https://github.com/krewbot-organization/LocalMuse/compare/v1.1.0...v1.1.1) (2026-12-04)


### Bug Fixes

* **apps:** a message to a silent assistant fails at its deadline; the chat no longer freezes at its end ([#106](https://github.com/krewbot-organization/LocalMuse/issues/106)) ([e734e39](https://github.com/krewbot-organization/LocalMuse/commit/e734e39731c4cadc5bb8f384690704530733fc88))
* **server:** end frozen Chrome for good, one sweep at a time, 2 browsers when hosted; friendNotes boot crash ([#107](https://github.com/krewbot-organization/LocalMuse/issues/107)) ([a9afe31](https://github.com/krewbot-organization/LocalMuse/commit/a9afe318bc32b3cc2c6a7c9adbde50b6c59d1894))

## [1.1.0](https://github.com/krewbot-organization/LocalMuse/compare/v1.0.2...v1.1.0) (2026-12-04)


### Features

* plan screen, storage everywhere, encrypted storage, system files download ([#103](https://github.com/krewbot-organization/LocalMuse/issues/103)) ([b602784](https://github.com/krewbot-organization/LocalMuse/commit/b60278484a97bc974b3e802af55b10871f2dca68))


### Bug Fixes

* **ci:** park the virtual screen's pointer, so a stray move can't end a test's drag ([#113](https://github.com/krewbot-organization/LocalMuse/issues/113)) ([6c06ef9](https://github.com/krewbot-organization/LocalMuse/commit/6c06ef9c4bf4c09f2d86a8845765026fa5573c8a))

## [1.0.2](https://github.com/krewbot-organization/LocalMuse/compare/v1.0.1...v1.0.2) (2026-12-04)


### Bug Fixes

* **ci:** release-please runs one at a time, so two quick pushes to main can't both release ([#111](https://github.com/krewbot-organization/LocalMuse/issues/111)) ([ce6498f](https://github.com/krewbot-organization/LocalMuse/commit/ce6498fd7edf1d062d17f430f67e8268cfaacf8d))

## [1.0.1](https://github.com/krewbot-organization/LocalMuse/compare/v1.0.0...v1.0.1) (2026-12-04)


### Bug Fixes

* **ios:** the iPhone's version is the release's (tag v1.0.1 → 1.0.1) ([#108](https://github.com/krewbot-organization/LocalMuse/issues/108)) ([6cced11](https://github.com/krewbot-organization/LocalMuse/commit/6cced11eddce7eaba28302cf2ddaebce381d3eb1))

## [1.0.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.14.0...v1.0.0) (2026-12-04)


### Features

* **container:** hosted storage folder with JuiceFS ([#97](https://github.com/krewbot-organization/LocalMuse/issues/97)) ([6e5fa3b](https://github.com/krewbot-organization/LocalMuse/commit/6e5fa3b7c6629fb0d4d3f114008bb550ce8cb611))


### Bug Fixes

* **server:** heartbeat says busy while work holds the machine ([#93](https://github.com/krewbot-organization/LocalMuse/issues/93)) ([e74379b](https://github.com/krewbot-organization/LocalMuse/commit/e74379b24f9900be71485ffdc731ecb33a539f12))
* **server:** quota warnings watch disks and memory only when hosted ([#102](https://github.com/krewbot-organization/LocalMuse/issues/102)) ([0d06c98](https://github.com/krewbot-organization/LocalMuse/commit/0d06c9828fe8f255911dc152849a68015aad4432))


### Miscellaneous Chores

* release 1.0.0 ([#105](https://github.com/krewbot-organization/LocalMuse/issues/105)) ([ea9be5b](https://github.com/krewbot-organization/LocalMuse/commit/ea9be5b0074a2596fe80477342cd2a3a210010cd))

## [0.14.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.13.0...v0.14.0) (2026-12-04)


### Features

* **mac:** double-click the top bar to zoom the window (Muse's) ([#98](https://github.com/krewbot-organization/LocalMuse/issues/98)) ([2f02f1c](https://github.com/krewbot-organization/LocalMuse/commit/2f02f1c07706ba500d3d42274fa9b4f5605d6a7f))

## [0.13.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.12.0...v0.13.0) (2026-12-03)


### Features

* **ios:** Settings as Muse's (a round ✕, categories in three cards) ([#95](https://github.com/krewbot-organization/LocalMuse/issues/95)) ([98e8845](https://github.com/krewbot-organization/LocalMuse/commit/98e8845374b12307010b8dfa9fd4257d2000d210))

## [0.12.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.11.0...v0.12.0) (2026-12-03)


### Features

* browser sessions as Muse shows them (live card in the chat, Browser tab in the panel) ([#90](https://github.com/krewbot-organization/LocalMuse/issues/90)) ([c5d5929](https://github.com/krewbot-organization/LocalMuse/commit/c5d59290e82e1d4f642b124cb777912e0df0629d))


### Bug Fixes

* **ios:** every way into a page opens it again ([#94](https://github.com/krewbot-organization/LocalMuse/issues/94)) ([61619e7](https://github.com/krewbot-organization/LocalMuse/commit/61619e70b66d45172055c375de95c4fe4f8015be))

## [0.11.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.10.1...v0.11.0) (2026-12-03)


### Features

* **ios:** a swipe from the left edge opens the drawer ([#87](https://github.com/krewbot-organization/LocalMuse/issues/87)) ([97cc6ff](https://github.com/krewbot-organization/LocalMuse/commit/97cc6ff856c8e772f4c232cbd79252164e2b4999))
* **ios:** pinch to zoom the live browser view ([#86](https://github.com/krewbot-organization/LocalMuse/issues/86)) ([b241d80](https://github.com/krewbot-organization/LocalMuse/commit/b241d80669054917203297a8f14a410d679ffd6a))


### Bug Fixes

* **ios:** a chat doesn't scroll itself to the end while it's dragged ([#88](https://github.com/krewbot-organization/LocalMuse/issues/88)) ([411c310](https://github.com/krewbot-organization/LocalMuse/commit/411c310494fe5ba8a64083170db0b6e948c97f10))

## [0.10.1](https://github.com/krewbot-organization/LocalMuse/compare/v0.10.0...v0.10.1) (2026-12-03)


### Bug Fixes

* **apps:** "Add your assistant Cody" in the assistant switcher ([#73](https://github.com/krewbot-organization/LocalMuse/issues/73)) ([ddda3f8](https://github.com/krewbot-organization/LocalMuse/commit/ddda3f8daf7783fa1a081d71c5513cd2ca524685))
* **apps:** Browser title and a divider in the iPhone menu ([#84](https://github.com/krewbot-organization/LocalMuse/issues/84)) ([5edeec3](https://github.com/krewbot-organization/LocalMuse/commit/5edeec35556565cd313287c05045e646ff611074))
* **server:** a stalled hosted assistant keeps its relay link ([#85](https://github.com/krewbot-organization/LocalMuse/issues/85)) ([71deb14](https://github.com/krewbot-organization/LocalMuse/commit/71deb14e7f2c795d3466d73643b109f889c4c1d5))
* the Mac's message box takes a click again; iPhone side chats and the menu's keyboard ([#82](https://github.com/krewbot-organization/LocalMuse/issues/82)) ([7dfec03](https://github.com/krewbot-organization/LocalMuse/commit/7dfec03217848abc793247d6ea6a6d789cd2797b))

## [0.10.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.9.3...v0.10.0) (2026-12-03)


### Features

* buy and manage KrewBot Cloud on the Mac with Stripe ([#76](https://github.com/krewbot-organization/LocalMuse/issues/76)) ([b191ed3](https://github.com/krewbot-organization/LocalMuse/commit/b191ed36501875055225765125c995beb531e3f1))
* iPhone layout like Muse, and the Mac Library and Spaces like Muse ([#77](https://github.com/krewbot-organization/LocalMuse/issues/77)) ([149b64b](https://github.com/krewbot-organization/LocalMuse/commit/149b64b82b7989c4df2522887f629940e506241b))
* Mac layout like Muse (rail, chats column, assistant panel, add assistant) ([#74](https://github.com/krewbot-organization/LocalMuse/issues/74)) ([8d73fd1](https://github.com/krewbot-organization/LocalMuse/commit/8d73fd15c34d19ad90ce603da54c0c7326c20ff4))
* memory the Muse way, and Library → System files on the Mac ([#75](https://github.com/krewbot-organization/LocalMuse/issues/75)) ([60115df](https://github.com/krewbot-organization/LocalMuse/commit/60115df6c6648a19357d123609653de31871d929))


### Bug Fixes

* Muse layout follow-ups (drawer under the clock, assistant names, Mac caret, UI tests) ([#79](https://github.com/krewbot-organization/LocalMuse/issues/79)) ([b276377](https://github.com/krewbot-organization/LocalMuse/commit/b276377658c7fa8a788f969a1f4369770c9954f0))

## [0.9.3](https://github.com/krewbot-organization/LocalMuse/compare/v0.9.2...v0.9.3) (2026-12-02)


### Bug Fixes

* a call on the voice model never waits for other chats ([#69](https://github.com/krewbot-organization/LocalMuse/issues/69)) ([9e13df1](https://github.com/krewbot-organization/LocalMuse/commit/9e13df1b471a62ffa9f859cc318071ab7d43dbee))

## [0.9.2](https://github.com/krewbot-organization/LocalMuse/compare/v0.9.1...v0.9.2) (2026-12-02)


### Bug Fixes

* a bare price on a button is a choice, not buying ([#67](https://github.com/krewbot-organization/LocalMuse/issues/67)) ([bcf319b](https://github.com/krewbot-organization/LocalMuse/commit/bcf319b57a6ad8eb24f8c7c02e48c6cc1f8a29b8))

## [0.9.1](https://github.com/krewbot-organization/LocalMuse/compare/v0.9.0...v0.9.1) (2026-12-02)


### Bug Fixes

* act on the user's own risk, and say the card has Always allow when they won't approve ([#64](https://github.com/krewbot-organization/LocalMuse/issues/64)) ([762680a](https://github.com/krewbot-organization/LocalMuse/commit/762680a29969b2e0a5cafbf51e42142681221593))
* each ChatGPT model version once in the model menu ([#65](https://github.com/krewbot-organization/LocalMuse/issues/65)) ([da8ba6e](https://github.com/krewbot-organization/LocalMuse/commit/da8ba6e71b83e6b50f102dbd39ab46e38fda684f))

## [0.9.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.8.0...v0.9.0) (2026-12-02)


### Features

* model lists for every provider, a voice-call model, and long app results kept whole ([#61](https://github.com/krewbot-organization/LocalMuse/issues/61)) ([ca14d84](https://github.com/krewbot-organization/LocalMuse/commit/ca14d845dc1aae442fea37454a02d5f72b0bc7ac))

## [0.8.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.7.5...v0.8.0) (2026-12-02)


### Features

* **voice:** PocketTTS voice, natural work talk, soft working sound ([#56](https://github.com/krewbot-organization/LocalMuse/issues/56)) ([013f68b](https://github.com/krewbot-organization/LocalMuse/commit/013f68bb040ef6d396a95af64f0632511184cbe6))


### Bug Fixes

* approved owner devices join a hosted assistant without a fresh Apple token ([#57](https://github.com/krewbot-organization/LocalMuse/issues/57)) ([18a098c](https://github.com/krewbot-organization/LocalMuse/commit/18a098cb9652d319c6f17771d09fcab7c88d76fc))
* **apps:** pin staging's current relay (krewbot-relay-staging) ([#55](https://github.com/krewbot-organization/LocalMuse/issues/55)) ([97679e8](https://github.com/krewbot-organization/LocalMuse/commit/97679e80485e55a061e4a3fe9f69d2f3b90fb0fc))

## [0.7.5](https://github.com/krewbot-organization/LocalMuse/compare/v0.7.4...v0.7.5) (2026-12-02)


### Bug Fixes

* **account:** a join retried with the token its own session spent is let in ([#53](https://github.com/krewbot-organization/LocalMuse/issues/53)) ([e563733](https://github.com/krewbot-organization/LocalMuse/commit/e5637338edea5a1be970b14c065f840635e1b8c0))

## [0.7.4](https://github.com/krewbot-organization/LocalMuse/compare/v0.7.3...v0.7.4) (2026-12-02)


### Bug Fixes

* **account:** send StoreKit's device verification ID with cloud/create ([#51](https://github.com/krewbot-organization/LocalMuse/issues/51)) ([f1c7177](https://github.com/krewbot-organization/LocalMuse/commit/f1c717717ef09802215a23570e3d868656c2d142))

## [0.7.3](https://github.com/krewbot-organization/LocalMuse/compare/v0.7.2...v0.7.3) (2026-12-02)


### Bug Fixes

* echo cancellation on voice calls ([#48](https://github.com/krewbot-organization/LocalMuse/issues/48)) ([3be7a8a](https://github.com/krewbot-organization/LocalMuse/commit/3be7a8aeb3c41485a179a5794bae9ebb0af44659))

## [0.7.2](https://github.com/krewbot-organization/LocalMuse/compare/v0.7.1...v0.7.2) (2026-12-02)


### Bug Fixes

* hosted rejoin after sign-out, refused join tokens, busy join rows, subscription shown as Apple has it ([#47](https://github.com/krewbot-organization/LocalMuse/issues/47)) ([7ed0431](https://github.com/krewbot-organization/LocalMuse/commit/7ed0431ecf5339c19bdbfdbfa675b131afce574d))
* **ios:** a purchase that went through gets its server (cancel then buy) ([#49](https://github.com/krewbot-organization/LocalMuse/issues/49)) ([fb381e4](https://github.com/krewbot-organization/LocalMuse/commit/fb381e4843373378f8ec671157f43bece0ddaabb))
* **ios:** the assistant face in the toolbar keeps its dark eyes ([#44](https://github.com/krewbot-organization/LocalMuse/issues/44)) ([a074c04](https://github.com/krewbot-organization/LocalMuse/commit/a074c044d6c3deda64ed921f96945d5b5994fd2f))

## [0.7.1](https://github.com/krewbot-organization/LocalMuse/compare/v0.7.0...v0.7.1) (2026-12-02)


### Bug Fixes

* voice call microphone heard on iPhone ([#38](https://github.com/krewbot-organization/LocalMuse/issues/38)) ([87e8f6f](https://github.com/krewbot-organization/LocalMuse/commit/87e8f6fdc33cd26087b5ef48cd1591ce09a0ed7e))

## [0.7.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.6.0...v0.7.0) (2026-12-02)


### Features

* generated assistant names ([#41](https://github.com/krewbot-organization/LocalMuse/issues/41)) ([2bc6e00](https://github.com/krewbot-organization/LocalMuse/commit/2bc6e00843d9df9c5a906be558af7ae31bf7c2b8))

## [0.6.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.5.1...v0.6.0) (2026-12-02)


### Features

* Workers beside Devices and Settings ([#36](https://github.com/krewbot-organization/LocalMuse/issues/36)) ([d55b097](https://github.com/krewbot-organization/LocalMuse/commit/d55b09785b7246e1a4c67291b1968d9245b7c52e))


### Bug Fixes

* signed in with a server, open it; no new server ([#39](https://github.com/krewbot-organization/LocalMuse/issues/39)) ([b5cf2e8](https://github.com/krewbot-organization/LocalMuse/commit/b5cf2e8bc1c530fcf4a6708c8c0c923c1b617baf))

## [0.5.1](https://github.com/krewbot-organization/LocalMuse/compare/v0.5.0...v0.5.1) (2026-12-02)


### Bug Fixes

* voice calls start on iPhone (CallKit voip mode) ([#35](https://github.com/krewbot-organization/LocalMuse/issues/35)) ([23f6413](https://github.com/krewbot-organization/LocalMuse/commit/23f64133fc0f94809c1d02b0045916b6289da45c))

## [0.5.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.4.0...v0.5.0) (2026-12-02)


### Features

* accounts only for hosted assistants; owner and guest devices; sign in before buying ([#32](https://github.com/krewbot-organization/LocalMuse/issues/32)) ([c79b295](https://github.com/krewbot-organization/LocalMuse/commit/c79b2956d353241bfd177fead59142f660536814))

## [0.4.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.3.0...v0.4.0) (2026-12-02)


### Features

* voice calls (alpha) ([#31](https://github.com/krewbot-organization/LocalMuse/issues/31)) ([9a78f43](https://github.com/krewbot-organization/LocalMuse/commit/9a78f43a279d24b8ea4fa07e4ac35b2d1f28b5cf))


### Bug Fixes

* iPhone QA issues of 2026-12-01 (web search, add-account card, duplicate message, chat screen) ([#29](https://github.com/krewbot-organization/LocalMuse/issues/29)) ([d224b1e](https://github.com/krewbot-organization/LocalMuse/commit/d224b1e683985920e83cf45225809ac343749e4c))

## [0.3.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.2.3...v0.3.0) (2026-12-01)


### Features

* open browsers in a Web section above Chats ([#27](https://github.com/krewbot-organization/LocalMuse/issues/27)) ([7b57dc2](https://github.com/krewbot-organization/LocalMuse/commit/7b57dc271c0209897d5bd2717063d2e7f13495e8))


### Bug Fixes

* **ios:** Manage subscription on the private server's error screen ([#26](https://github.com/krewbot-organization/LocalMuse/issues/26)) ([fa714c9](https://github.com/krewbot-organization/LocalMuse/commit/fa714c941857297198393d4d4bde0a108854037f))

## [0.2.3](https://github.com/krewbot-organization/LocalMuse/compare/v0.2.2...v0.2.3) (2026-12-01)


### Features

* a hosted assistant takes a purchase-made account's devices by key and approval ([#16](https://github.com/krewbot-organization/LocalMuse/issues/16)) ([d5f6063](https://github.com/krewbot-organization/LocalMuse/commit/d5f60634a7c2fa6d4f5b49e7607591efa06354af))
* a minimal sidebar that shows only what you have ([#15](https://github.com/krewbot-organization/LocalMuse/issues/15)) ([7c35524](https://github.com/krewbot-organization/LocalMuse/commit/7c355245f04562bf5ee84ce5afdfbe65993421a2))
* buying KrewBot Cloud on the iPhone signs you in, no Sign in with Apple ([#20](https://github.com/krewbot-organization/LocalMuse/issues/20)) ([4b10f06](https://github.com/krewbot-organization/LocalMuse/commit/4b10f06e301d22bea1400001afe1d90195617d30))
* friends share spaces, calendar, a note and rules only ([6bcff4a](https://github.com/krewbot-organization/LocalMuse/commit/6bcff4abf478cd2687fb663f10827815c2e42882))
* one short prompt on both engines: SOUL.md, tool basics, instructions, MEMORY.md ([60625eb](https://github.com/krewbot-organization/LocalMuse/commit/60625ebfda355c4ff552e1ecaa22c88538ad8adc))
* SOUL.md and MEMORY.md cards at the end of Settings → KrewBot ([046c565](https://github.com/krewbot-organization/LocalMuse/commit/046c565a28bead11c1899939b1fe13da239fb247))


### Bug Fixes

* no git-commit attribution note in the Claude engine's requests ([8d2c89a](https://github.com/krewbot-organization/LocalMuse/commit/8d2c89a78b37397ec776d08e1ac9314cd69a37f9))
* review: memory cards follow-ups ([0cf3f2d](https://github.com/krewbot-organization/LocalMuse/commit/0cf3f2d2487280e77fcb4979dc90aee8fd88beb9))
* review: one home per fact in the prompt, manual and news pass ([b748f77](https://github.com/krewbot-organization/LocalMuse/commit/b748f77072e787e04366fcc237e1ef7dd3f0c7d3))
* review: refuse account settings, shorter settings_get, one home per fact ([408d4ce](https://github.com/krewbot-organization/LocalMuse/commit/408d4ce8a0c0c9ea7e4b725c477e63260c7a676c))
* the account settings' text no longer says what the refusal enforces ([1f382a5](https://github.com/krewbot-organization/LocalMuse/commit/1f382a50f396d08ee011830922ce68af0172cc3f))
* the server tests that failed on CI by timing, and a move channel bug behind one ([#24](https://github.com/krewbot-organization/LocalMuse/issues/24)) ([e727cc0](https://github.com/krewbot-organization/LocalMuse/commit/e727cc066640eb9012bce20584be78fdc2eaa3c1))
* the SOUL.md / MEMORY.md sheet shows the whole page; iPhone UI test for the cards ([89d75ac](https://github.com/krewbot-organization/LocalMuse/commit/89d75ac00ddfdba15c79fd4bf6157a0685fa20c3))


### Miscellaneous Chores

* release 0.2.3 ([#22](https://github.com/krewbot-organization/LocalMuse/issues/22)) ([68f493b](https://github.com/krewbot-organization/LocalMuse/commit/68f493bbd6a11fe244b7d0fc8a9eaaa97de0a313))

## [0.2.2](https://github.com/krewbot-organization/LocalMuse/compare/v0.2.1...v0.2.2) (2026-12-01)


### Features

* simpler onboarding: the private server from the first screen, two-plan AI choice ([#11](https://github.com/krewbot-organization/LocalMuse/issues/11)) ([4766361](https://github.com/krewbot-organization/LocalMuse/commit/4766361763183fabca7432efa656d16bed2149b9))


### Miscellaneous Chores

* release 0.2.2 ([#14](https://github.com/krewbot-organization/LocalMuse/issues/14)) ([5ff62a1](https://github.com/krewbot-organization/LocalMuse/commit/5ff62a123a0e896dd4b3c9d15c38760e139db050))

## [0.2.1](https://github.com/krewbot-organization/LocalMuse/compare/v0.2.0...v0.2.1) (2026-12-01)


### Features

* iPhone first launch offers your Mac or a paid KrewBot Cloud server ([#2](https://github.com/krewbot-organization/LocalMuse/issues/2)) ([7c9d722](https://github.com/krewbot-organization/LocalMuse/commit/7c9d722f602834b680807486f3aa4047ecccfa89))


### Miscellaneous Chores

* release 0.2.1 ([#10](https://github.com/krewbot-organization/LocalMuse/issues/10)) ([33e627d](https://github.com/krewbot-organization/LocalMuse/commit/33e627da7cc5ffa72b22bf21d930b7efef49a194))

## [0.2.0](https://github.com/krewbot-organization/LocalMuse/compare/v0.1.2...v0.2.0) (2026-12-01)


### Continuous Integration

* release with release-please and dev, beta and prod channels ([36ff7a9](https://github.com/krewbot-organization/LocalMuse/commit/36ff7a914262df1d4e763ecab681b750f47a57d3))
