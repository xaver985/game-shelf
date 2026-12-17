// These are alternate search terms, never evidence of ownership. Use full
// names only so e.g. a sequel, soundtrack or DLC cannot match a base-game key.
const titles = [
  ["Stardew Valley", "星露谷物语", "星露谷物語", "星露谷"],
  ["Stardew Valley Soundtrack", "星露谷物语原声带", "星露谷物語原聲帶", "星露谷物语原声音乐"],
  ["Portal", "传送门", "傳送門"],
  ["Portal 2", "传送门2", "傳送門2"],
  ["Half-Life", "半条命", "半衰期", "戰慄時空"],
  ["Half-Life 2", "半条命2", "半衰期2", "戰慄時空2"],
  ["Left 4 Dead 2", "求生之路2", "惡靈勢力2"],
  ["Hollow Knight", "空洞骑士", "空洞騎士", "窟窿騎士"],
  ["Hollow Knight: Silksong", "空洞骑士丝之歌", "空洞騎士絲之歌", "丝之歌", "絲之歌"],
  ["Hades", "哈迪斯", "黑帝斯"],
  ["Hades II", "哈迪斯2", "哈迪斯II", "黑帝斯2", "黑帝斯II"],
  ["Celeste", "蔚蓝", "蔚藍"],
  ["Dead Cells", "死亡细胞", "死亡細胞"],
  ["Slay the Spire", "杀戮尖塔", "殺戮尖塔"],
  ["Slay the Spire 2", "杀戮尖塔2", "殺戮尖塔2"],
  ["Balatro", "小丑牌"],
  ["Vampire Survivors", "吸血鬼幸存者", "吸血鬼倖存者"],
  ["Terraria", "泰拉瑞亚", "泰拉瑞亞"],
  ["Don't Starve", "饥荒", "飢荒"],
  ["Don't Starve Together", "饥荒联机版", "飢荒聯機版", "饥荒联机"],
  ["Oxygen Not Included", "缺氧"],
  ["RimWorld", "环世界", "環世界", "边缘世界", "邊緣世界"],
  ["Factorio", "异星工厂", "異星工廠"],
  ["Dyson Sphere Program", "戴森球计划", "戴森球計劃"],
  ["Dave the Diver", "潜水员戴夫", "潛水員戴夫"],
  ["It Takes Two", "双人成行", "雙人成行"],
  ["Split Fiction", "双影奇境", "雙影奇境"],
  ["Outer Wilds", "星际拓荒", "星際拓荒"],
  ["Disco Elysium", "极乐迪斯科", "極樂迪斯可"],
  ["Baldur's Gate 3", "博德之门3", "博德之門3", "柏德之門3"],
  ["Cyberpunk 2077", "赛博朋克2077", "電馭叛客2077"],
  ["The Witcher 3: Wild Hunt", "巫师3", "巫师3狂猎", "巫師3", "巫師3狂獵"],
  ["Red Dead Redemption 2", "荒野大镖客2", "荒野大镖客救赎2", "碧血狂殺2"],
  ["Elden Ring", "艾尔登法环", "艾爾登法環", "老头环", "老頭環"],
  ["Sekiro: Shadows Die Twice", "只狼", "只狼影逝二度", "隻狼", "隻狼暗影雙死"],
  ["Black Myth: Wukong", "黑神话悟空", "黑神話悟空"],
  ["Monster Hunter: World", "怪物猎人世界", "魔物獵人世界"],
  ["Monster Hunter Rise", "怪物猎人崛起", "魔物獵人崛起"],
  ["Monster Hunter Wilds", "怪物猎人荒野", "魔物獵人荒野"],
  ["Sid Meier's Civilization VI", "文明6", "文明VI", "文明帝國6", "文明帝國VI"],
  ["Cities: Skylines", "城市天际线", "城市天際線", "都市天际线", "大都會天際"],
  ["Euro Truck Simulator 2", "欧洲卡车模拟2", "歐洲卡車模擬2", "欧卡2"],
  ["No Man's Sky", "无人深空", "無人深空"],
  ["The Binding of Isaac: Rebirth", "以撒的结合重生", "以撒的結合重生"],
  ["The Elder Scrolls V: Skyrim", "上古卷轴5天际", "上古卷轴V天际", "上古卷軸5無界天際"],
];

const key = s => s.normalize("NFKC").toLowerCase().replace(/[\s:·・—-]+/g,"");
const aliases = new Map();
for (const [name,...translations] of titles) {
  for (const title of translations) aliases.set(key(title),name);
}

export function titleTerms(query) {
  // Leave symbols in non-Chinese titles alone. Normalize full-width digits
  // and remove book-title brackets before asking either store.
  if (!/\p{Script=Han}/u.test(query)) return {term:query};
  const term = query.normalize("NFKC").replace(/^《(.+)》$|^「(.+)」$|^『(.+)』$/u,"$1$2$3")
    .trim().replace(/\s+/gu," ");
  return {term,alias:aliases.get(key(term))};
}
