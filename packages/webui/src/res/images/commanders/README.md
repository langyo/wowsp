# Commander portraits

Real unique-commander portraits sliced from the game's gui_0001.pkg
(`/gui/crew_commander/base/**`), downscaled to 256px and converted to webp by
`scripts/extract/build_planner_data.py`. File stems follow the in-game
portrait names; `data/commanders.json` maps each commander to its portrait.

The Lesta roster (`data/commanders_lesta.json`) reuses those stems where the
two clients share a captain, and adds the Lesta-only portraits here: TOGO,
MAKAROV, MK_MT, Willis_Lee, Jason_Tumanoff, and the USSR Ovechkin premium /
hell variants (the Ovechkin costume art is shared with the US variants). The
three glossary extras and the two Ovechkin copies follow the same in-game
`/gui/crew_commander/base` names; Willis Lee and Jason Tumanoff come from
Lesta's public wiki art. The WG client ships flat-white placeholders for the
two CN event captains (CNBANNY / CNRABBIT), so those shared stems stay
untouched and the Lesta roster points at `CNBANNY_Lesta.webp` /
`CNRABBIT_Lesta.webp` instead — the official Chinese-client event art cut
out from the 2021 "种花家的兔子" page
(`wowsgame.cn/zh-cn/news/general-news/0101CN_natu_coop/`).
