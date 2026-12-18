<!-- patch-id: party-progression-batched-combat-2026-12-18 -->

# What's New

## Party Levels

I decided to deviate from the original streamlined vision of only having levels for the player by finally adding levels to party members as well.

---

![Party members with levels](./whatsnew-assets/party-levels.png)

---

I have done this by leveraging code instead of having the State Tracker parse XP gains, reducing its load. With the new method, the narrator outputs a line like: *(XP: `[XP:PARTY:40|Backed the Open Road charter]`)*. This is then deterministically parsed by regex and added to the XP in the State Tracker.

---

![Party XP award](./whatsnew-assets/party-xp.png)

---

Now your party also has proper progression. As evident from the screenshot above, you can defer a level-up, which then adds a glowing "LEVEL UP" button to the State Tracker where you can initiate the level-up again.

## Progression Documents

I've added support for what I call progression documents. These are text files you can upload which guide the AI whenever you create a character or level up. These are especially handy with smaller models that aren't as knowledgeable/reliable about D&D. They also ensure fair character progression.

---

![Progression documents](./whatsnew-assets/progression-docs.png)

---

Multihog ships with a default document called Multihog Core. This is an adaptation of D&D which supplies things such as BAB (base attack bonus) progression, skill progression, etc. It is mostly only covers the math, not things such as class features or feats. This is so that it's open for homebrew and the AI improvising.

---

![Multihog Core progression](./whatsnew-assets/core-progression.png)

---

You can upload your own documents, which allows you to either do 1:1 faithful D&D progression (including feats and so on), or any kind of homebrew, etc. It allows you to have consistent character development paths across campaigns as well.

You can select between different types of XP math. The default is Shared, which simply means that everyone gets awarded the same XP, essentially duplicating the XP across your party. Split is the classic method of dividing it between your party. I've decided to make it a bit more lenient by using square root division, 1/√N, instead of 1/N, because I fear the party would otherwise get too little XP. This is an empirical question which will have to be judged from practice.

---

![XP distribution settings](./whatsnew-assets/xp-math.png)

---

## Batched Combat

Since this framework uses a quasi-real-time system (influenced by CRPG real-time with pause systems!) that resolves combat encounters in single, large outputs instead of going turn-by-turn, large combat encounters can bog down models in their CoT/reasoning stage, sometimes indefinitely. Batched combat remedies that issue.

---

![Batched combat](./whatsnew-assets/batched-combat.png)

---

Instead of doing everyone's turn in the same output, the engine is now able to split the output in the background, while still rendering it as one! At the start of combat, a new Combat Initializer generates all the enemy stats and automatically rolls for initiative. Combat is then resolved in batches if necessary. You can set the minimum threshold for batching in Game Systems.

---

![Combat batching settings](./whatsnew-assets/combat-settings.png)

---
