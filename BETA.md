# The beta branch

`beta` is what KrewBot's beta users run: Beta 1 (tag `beta-1`, commit `cf9220b`) plus the fixes chosen for
them. Work continues on `main`; nothing reaches `beta` except by a pull request into it.

- A fix for beta users: branch from `beta`, open a pull request into `beta`, and land it on `main` too.
- The next beta: move `beta` forward to a tested `main` commit.
- Each beta is tagged `beta-N`, with the Mac version and the iPhone build number in the tag's message.
