// SPDX-License-Identifier: GPL-3.0-or-later
// A small language detector, for Translate's "Detect Language" on Mozilla's
// engine, which has none of its own. It looks first at the alphabet a text
// is written in, which settles most languages on its own (Greek, Thai,
// Hebrew), then, among languages that share an alphabet, at letters only
// one of them uses and at the short words each uses most ("the", "und",
// "että"). It says nothing rather than guess: a text too short, or as like
// one language as another (Croatian and Bosnian, often), gets null, and the
// person is asked to choose under From. No Electron, Node or React imports.

/** How much a sign of a language counts, by what it is. */
const WORD = 1;
const LETTER = 0.5;

/** Letters a text needs before it is guessed at all. */
export const MIN_LETTERS = 20;

/** What the best guess must score at least, and how far ahead of the
 *  next it must be: by this much, and by this share of its own score. */
const LEAST = 3;
const AHEAD = 2;
const AHEAD_SHARE = 0.1;

/** What is looked at, at most: enough to tell, quick to read. */
const SAMPLE_CHARS = 6000;

type Signs = {
  /** The words it uses most, lower case. */
  words?: string;
  /** Letters it uses that its neighbours mostly don't. */
  letters?: string;
};

/** Languages that share the Latin alphabet, with what tells them apart. */
const LATIN: Record<string, Signs> = {
  af: {
    words:
      'die en van is in het nie om te op wat met vir sy dat hy ek was ook word aan uit maar kan sal hulle jy',
    letters: 'ê',
  },
  az: {
    words:
      'bir və bu da də üçün ilə çox nə o kimi daha amma var olaraq olan ən qədər sonra deyil mən sən hər şey ki isə',
    letters: 'əqx',
  },
  bs: {
    words:
      'i je u da se na za su od ne s a koji kao iz ali šta će bi sam ili do to li kako samo nije biti koja može također hiljada',
  },
  ca: {
    words:
      'el la els les i de que a en per amb un una del no és al com més però també són va ha aquest aquesta seu molt',
    letters: 'ŀ',
  },
  cs: {
    words:
      'a se na je že v to s z do o jsou jak ale by jako tak pro které který už jsem byl být nebo také při jeho však podle',
    letters: 'řůě',
  },
  da: {
    words:
      'og at det er en til af på som med for den de ikke har et jeg der vi kan var men også fra eller hun han når være efter nu hvad mig dig meget blev bliver',
    letters: 'æø',
  },
  de: {
    words:
      'der die und das ist nicht ein eine zu den von mit sich des auf für im dem auch es wir ich sie werden wird sind oder aber wie bei',
    letters: 'ß',
  },
  en: {
    words:
      'the and of to is in that it was for with you this are have be not on at by from they we which will would there their what been has',
  },
  es: {
    words:
      'el la los las y que de en es por con para una un del se no al lo como más pero sus este esta ha son fue muy',
    letters: 'ñ¿¡',
  },
  et: {
    words:
      'ja on ei see et oli ka kui aga ta nad mis või ning siis seda olla kes juba veel mida oma need selle peab väga',
    letters: 'õ',
  },
  eu: {
    words:
      'eta da ez du bat ere dira zen baina edo hau hori beste ditu izan egin dute bere oso behar gero nire zuen baita dago',
  },
  fi: {
    words:
      'ja on ei se että oli hän mutta myös kun tai ovat ole joka sen niin kanssa vain mitä tämä nyt jos sitä olla kuin',
  },
  fr: {
    words:
      'le la les et des est une un du que pour dans ce qui pas sur au avec il elle sont nous vous mais ou cette aux ont été',
    letters: 'œ',
  },
  gl: {
    words:
      'o a os as e que de do da en un unha para con non no na é por se máis foi ao el ela son tamén moi pero como',
  },
  hr: {
    words:
      'i je u da se na za su od ne s a koji kao iz ali što će bi sam ili do to li kako samo nije biti koja može također tko',
  },
  hu: {
    words:
      'a az és hogy nem is egy van de meg ez már csak volt mint el ki még azt minden vagy ami nagyon lesz ezt kell',
    letters: 'őű',
  },
  id: {
    words:
      'yang dan di ini itu dengan untuk tidak dari dalam akan pada juga ke ada saya kami mereka bisa karena oleh sudah atau lebih telah seperti adalah kita bahwa',
  },
  is: {
    words:
      'og að í á er sem til um við ekki en var með það fyrir af hann hún eru þetta eða frá þá einnig verður hefur þess',
    letters: 'ðþ',
  },
  it: {
    words:
      'il la le che di e è un una per non del della con sono gli nel alla anche come ma questo più si ha dei delle',
  },
  lt: {
    words:
      'ir kad yra į su iš ne kaip bet tai buvo jis ji už apie arba taip dar jo nuo kuris kuri tik labai bus gali šis',
    letters: 'ąęėįųū',
  },
  lv: {
    words:
      'un ir ka uz ar no par kas ne bet tas bija viņš viņa kā arī vai to tikai ļoti var šis pēc savu būt jau lai tā',
    letters: 'āēīūļķņģ',
  },
  ms: {
    words:
      'yang dan di ini itu dengan untuk tidak dari dalam akan pada juga ke ada saya kami mereka boleh kerana oleh sudah atau lebih telah seperti adalah kita bahawa',
  },
  nb: {
    words:
      'og i det er en til av på som med for den de ikke har et jeg vi kan var men også fra eller hun han når være etter nå hva meg deg mye ble blir',
    letters: 'æø',
  },
  nl: {
    words:
      'de het een en van is dat op te in niet zijn met voor er ook maar aan die wordt als om bij naar deze heeft kan ze wij',
  },
  pl: {
    words:
      'i w nie się na że z do to jest o jak ale po co tak za od przez jego dla czy już tylko są był jej może które oraz',
    letters: 'łąęśźżćń',
  },
  pt: {
    words:
      'o os as e que de do da dos das em um uma para com não no na é por se mais foi ao ele ela são também muito',
    letters: 'ãõ',
  },
  ro: {
    words:
      'și de la în că cu nu să pe o a din este un care pentru mai sunt ce se sau dar au fost al lui acest această',
    letters: 'ășțâî',
  },
  sk: {
    words:
      'a sa na je že v to s z do o sú ako ale by tak pre ktoré ktorý už som bol byť alebo aj pri jeho však podľa nie',
    letters: 'ľĺŕô',
  },
  sl: {
    words:
      'in je da se na za so ki pa ne z v s tudi bi kot od po lahko ali bo smo sem ta to še že kar tem biti',
  },
  sq: {
    words:
      'dhe të në e i një për me nga që është nuk se si por ka do janë ishte më ose edhe kjo ky tij saj shumë',
    letters: 'ë',
  },
  sv: {
    words:
      'och att det som en är på av för med till den inte har ett de jag om var men så vi kan från eller också när vara',
    letters: 'åäö',
  },
  tl: {
    words:
      'ang ng sa na at mga ay si ni ko ito hindi kung para siya ako niya may din rin lang pero kami sila nang ka natin',
  },
  tr: {
    words:
      'bir ve bu da de için ile çok ne o gibi daha ama var olarak olan en kadar sonra değil ben sen mi her şey ki',
    letters: 'ğışı',
  },
  vi: {
    words:
      'và của là có không được một các cho những trong với này đã người để khi đến cũng như từ thì ra nhưng tôi chúng rất sẽ về năm',
    letters: 'ơưđạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ',
  },
};

/** Languages that share the Cyrillic alphabet. */
const CYRILLIC: Record<string, Signs> = {
  be: {
    words:
      'і у не на што з ён як гэта па але да ад за так ўсё яна быў яго толькі або ўжо для мы бы калі яшчэ ў',
    letters: 'ўі',
  },
  bg: {
    words:
      'и в не на че с той как това по но да от за така се тя беше само или вече ние би когато още са е',
    letters: 'ъ',
  },
  ru: {
    words:
      'и в не на что с он как это по но к из у за так же от все она был его только или уже для мы бы когда ещё',
    letters: 'ыэё',
  },
  sr: {
    words:
      'и у не на да је се са од за као што али из то су ће би само или који која када још може',
    letters: 'ђјљњћџ',
  },
  uk: {
    words:
      'і в не на що з він як це по але до із у за так від все вона був його тільки або вже для ми би коли ще та й',
    letters: 'іїєґ',
  },
};

/** Languages that share the Arabic alphabet: told apart by letters. */
const ARABIC: Record<string, Signs> = {
  ar: {
    words: 'في من على إلى أن عن مع هذا هذه التي الذي كان',
    letters: 'يكة',
  },
  fa: {
    words: 'و در به از که این را با است برای آن یک می',
    letters: 'پچژگیک',
  },
  ug: { letters: 'ېۆۇۈەۋ' },
  ur: {
    words: 'کے میں کی ہے اور کا کو سے نے یہ ہیں',
    letters: 'ٹڈڑںےھ',
  },
};

/** Languages that share Devanagari. */
const DEVANAGARI: Record<string, Signs> = {
  hi: {
    words: 'है के में की और का को से हैं पर यह था भी नहीं लिए',
  },
  mr: {
    words: 'आहे आणि या व हे ते मध्ये होते नाही त्या केले आहेत साठी',
    letters: 'ळ',
  },
};

/** Characters only Simplified or only Traditional Chinese uses, as pairs
 *  of the same character in each. */
const SIMPLIFIED =
  '们这国说时会来个为学对发过还没动经进长门问间东车书话语现开关么';
const TRADITIONAL =
  '們這國說時會來個為學對發過還沒動經進長門問間東車書話語現開關麼';

/** Alphabets that are one language's each, among those translated. */
const ONE_LANGUAGE: [RegExp, string][] = [
  [/\p{Script=Greek}/u, 'el'],
  [/\p{Script=Hebrew}/u, 'he'],
  [/\p{Script=Bengali}/u, 'bn'],
  [/\p{Script=Gujarati}/u, 'gu'],
  [/\p{Script=Kannada}/u, 'kn'],
  [/\p{Script=Malayalam}/u, 'ml'],
  [/\p{Script=Tamil}/u, 'ta'],
  [/\p{Script=Telugu}/u, 'te'],
  [/\p{Script=Thai}/u, 'th'],
  [/\p{Script=Hangul}/u, 'ko'],
];

/** The alphabets that several languages share, with theirs. */
const SHARED: [RegExp, Record<string, Signs>][] = [
  [/\p{Script=Latin}/u, LATIN],
  [/\p{Script=Cyrillic}/u, CYRILLIC],
  [/\p{Script=Arabic}/u, ARABIC],
  [/\p{Script=Devanagari}/u, DEVANAGARI],
];

const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const han = /\p{Script=Han}/u;

/** Each word list as a set, made once. */
const wordSets = new Map<Signs, Set<string>>();
const wordsOf = (signs: Signs) => {
  let set = wordSets.get(signs);
  if (!set) {
    set = new Set(signs.words?.split(' ') ?? []);
    wordSets.set(signs, set);
  }
  return set;
};

/**
 * The language `text` is written in, of the codes in `among`; null when it
 * can't tell, or the language isn't among them. Chinese is told as
 * "zh-Hans" or "zh-Hant" by the characters it uses.
 */
export function detectLanguage(
  text: string,
  among: readonly string[],
): string | null {
  const sample = text.slice(0, SAMPLE_CHARS);
  const letters = [...sample].filter((char) => /\p{L}/u.test(char));
  if (letters.length < MIN_LETTERS) return null;
  const allowed = (code: string | null) =>
    code !== null && among.includes(code) ? code : null;

  // The alphabet most of the letters are in.
  const counts = new Map<string, number>();
  const count = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const char of letters) {
    if (kana.test(char)) count('kana');
    else if (han.test(char)) count('han');
    else {
      const one = ONE_LANGUAGE.find(([script]) => script.test(char));
      if (one) count(one[1]);
      else {
        const shared = SHARED.findIndex(([script]) => script.test(char));
        if (shared !== -1) count(`shared:${shared}`);
      }
    }
  }
  const [script, most] = [...counts.entries()].reduce(
    (best, one) => (one[1] > best[1] ? one : best),
    ['', 0],
  );
  // A text of mixed alphabets with none ahead is left to the person.
  if (most < letters.length / 2) {
    // Japanese mixes kana with Chinese characters.
    const cjk = (counts.get('kana') ?? 0) + (counts.get('han') ?? 0);
    if (cjk >= letters.length / 2 && (counts.get('kana') ?? 0) > 0) {
      return allowed('ja');
    }
    return null;
  }
  if (script === 'kana') return allowed('ja');
  if (script === 'han') {
    if ((counts.get('kana') ?? 0) >= most / 10) return allowed('ja');
    return allowed(chineseScript(sample));
  }
  if (!script.startsWith('shared:')) return allowed(script);

  const family = SHARED[Number(script.slice('shared:'.length))][1];
  const candidates = Object.keys(family).filter((code) => among.includes(code));
  if (candidates.length === 0) return null;
  return bestOf(sample.toLowerCase(), candidates, family);
}

/** Simplified or Traditional Chinese, by the characters only one uses;
 *  null if neither shows. */
function chineseScript(text: string): string | null {
  let simplified = 0;
  let traditional = 0;
  for (const char of text) {
    if (SIMPLIFIED.includes(char)) simplified += 1;
    else if (TRADITIONAL.includes(char)) traditional += 1;
  }
  if (simplified === traditional) return null;
  return simplified > traditional ? 'zh-Hans' : 'zh-Hant';
}

/**
 * Which of `candidates` the lower-case `text` is most like, by its words
 * and letters. A sign several candidates share counts for each of them,
 * so only what tells them apart puts one ahead; null unless the best is
 * clearly ahead, as a guess between neighbours is worse than asking.
 */
function bestOf(
  text: string,
  candidates: readonly string[],
  family: Record<string, Signs>,
): string | null {
  const words = text.normalize('NFC').match(/[\p{L}\p{M}]+/gu) ?? [];
  const holders = (has: (signs: Signs) => boolean) =>
    candidates.filter((code) => has(family[code]));
  const scores = new Map(candidates.map((code) => [code, 0]));
  const add = (codes: string[], weight: number) => {
    for (const code of codes) {
      scores.set(code, scores.get(code)! + weight);
    }
  };
  const wordHolders = new Map<string, string[]>();
  for (const word of words) {
    let codes = wordHolders.get(word);
    if (!codes) {
      codes = holders((signs) => wordsOf(signs).has(word));
      wordHolders.set(word, codes);
    }
    add(codes, WORD);
  }
  for (const char of text) {
    if (!/\p{L}/u.test(char)) continue;
    add(
      holders((signs) => signs.letters?.includes(char) ?? false),
      LETTER,
    );
  }
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  const [best, second] = ranked;
  if (!best || best[1] < LEAST) return null;
  const lead = best[1] - (second?.[1] ?? 0);
  if (lead < Math.max(AHEAD, best[1] * AHEAD_SHARE)) return null;
  return best[0];
}
