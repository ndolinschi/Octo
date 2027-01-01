const NON_EN_DIACRITICS = new Set("ăâîșțĂÂÎȘȚäöüßÄÖÜñáéíóúÁÉÍÓÚ¿¡çÇèêëàùûôœŒłńśźżŁŃŚŹŻ");

/** Latin diacritics alone do not imply non-English (e.g. accented names in English questions). */
export function latinNonEnglish(diacritics: number, asciiLetters: number): boolean {
  if (diacritics < 2) {
    return false;
  }
  return diacritics >= 4 || diacritics * 3 > asciiLetters;
}

export function detectNonEnglish(text: string): { nonEnglish: boolean; hint: string } {
  let cyrillic = 0;
  let cjk = 0;
  let otherScript = 0;
  let diacritics = 0;
  let asciiLetters = 0;
  const sample = text.slice(0, 2000);
  for (const ch of sample) {
    const o = ch.codePointAt(0) ?? 0;
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
      asciiLetters += 1;
    }
    if (o < 128) {
      continue;
    }
    if (o >= 0x0400 && o <= 0x04ff) {
      cyrillic += 1;
      if (cyrillic >= 2) {
        return { nonEnglish: true, hint: "cyrillic" };
      }
    } else if ((o >= 0x4e00 && o <= 0x9fff) || (o >= 0x3040 && o <= 0x30ff) || (o >= 0xac00 && o <= 0xd7af)) {
      cjk += 1;
      if (cjk >= 2) {
        return { nonEnglish: true, hint: "cjk" };
      }
    } else if (NON_EN_DIACRITICS.has(ch)) {
      diacritics += 1;
      if (latinNonEnglish(diacritics, asciiLetters)) {
        return { nonEnglish: true, hint: "latin_non_en" };
      }
    } else if ((o >= 0x0600 && o <= 0x06ff) || (o >= 0x0590 && o <= 0x05ff) || (o >= 0x0900 && o <= 0x097f)) {
      otherScript += 1;
      if (otherScript >= 2) {
        return { nonEnglish: true, hint: "other_script" };
      }
    }
  }
  if (cyrillic >= 1) {
    return { nonEnglish: true, hint: "cyrillic" };
  }
  if (cjk >= 1) {
    return { nonEnglish: true, hint: "cjk" };
  }
  return { nonEnglish: false, hint: "en" };
}
