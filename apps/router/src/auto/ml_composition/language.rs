const NON_EN_DIACRITICS: &str = "ăâîșțĂÂÎȘȚäöüßÄÖÜñáéíóúÁÉÍÓÚ¿¡çÇèêëàùûôœŒłńśźżŁŃŚŹŻ";

fn latin_non_english(diacritics: u32, ascii_letters: u32) -> bool {
    if diacritics < 2 {
        return false;
    }
    diacritics >= 4 || diacritics * 3 > ascii_letters
}

pub fn detect_non_english(text: &str) -> (bool, &'static str) {
    let sample = text.chars().take(2000);
    let mut cyrillic = 0u32;
    let mut cjk = 0u32;
    let mut other_script = 0u32;
    let mut diacritics = 0u32;
    let mut ascii_letters = 0u32;
    for ch in sample {
        let o = ch as u32;
        if ch.is_ascii_alphabetic() {
            ascii_letters += 1;
        }
        if o < 128 {
            continue;
        }
        if (0x0400..=0x04FF).contains(&o) {
            cyrillic += 1;
            if cyrillic >= 2 {
                return (true, "cyrillic");
            }
        } else if (0x4E00..=0x9FFF).contains(&o)
            || (0x3040..=0x30FF).contains(&o)
            || (0xAC00..=0xD7AF).contains(&o)
        {
            cjk += 1;
            if cjk >= 2 {
                return (true, "cjk");
            }
        } else if NON_EN_DIACRITICS.contains(ch) {
            diacritics += 1;
            if latin_non_english(diacritics, ascii_letters) {
                return (true, "latin_non_en");
            }
        } else if (0x0600..=0x06FF).contains(&o)
            || (0x0590..=0x05FF).contains(&o)
            || (0x0900..=0x097F).contains(&o)
        {
            other_script += 1;
            if other_script >= 2 {
                return (true, "other_script");
            }
        }
    }
    if cyrillic >= 1 {
        return (true, "cyrillic");
    }
    if cjk >= 1 {
        return (true, "cjk");
    }
    (false, "en")
}
