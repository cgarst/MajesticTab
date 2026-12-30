//! How far to shift so a guitar tuned one way sounds in a tab's tuning.

/// The shift to apply, and the strings it does not cover.
#[derive(Debug, PartialEq, Eq)]
pub struct Fit {
    /// Negative is down.
    pub semitones: i32,
    /// (string, semitones to retune it by), strings counted from 1 at the highest as players do.
    pub retune: Vec<(usize, i32)>,
}

/// `guitar` and `tab` are the open strings as MIDI note numbers, lowest first. A shifter moves every string alike, so
/// the shift is the one most strings need; a drop tuning still needs its low string turned by hand. With different
/// string counts the highest strings are compared.
pub fn fit(guitar: &[u8], tab: &[u8]) -> Fit {
    let offsets: Vec<i32> =
        guitar.iter().rev().zip(tab.iter().rev()).map(|(g, t)| i32::from(*t) - i32::from(*g)).collect();
    let count = |x: i32| offsets.iter().filter(|&&o| o == x).count();
    let semitones = offsets.iter().copied().max_by_key(|&o| (count(o), -o.abs())).unwrap_or(0);
    let retune = offsets
        .iter()
        .enumerate()
        .filter(|&(_, &o)| o != semitones)
        .map(|(i, &o)| (i + 1, o - semitones))
        .collect();
    Fit { semitones, retune }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STANDARD: [u8; 6] = [40, 45, 50, 55, 59, 64];

    fn fits(tab: [u8; 6]) -> Fit {
        fit(&STANDARD, &tab)
    }

    #[test]
    fn a_whole_tuning_moved_is_covered() {
        assert_eq!(fits(STANDARD), Fit { semitones: 0, retune: vec![] });
        assert_eq!(fits([39, 44, 49, 54, 58, 63]), Fit { semitones: -1, retune: vec![] });
        assert_eq!(fits([38, 43, 48, 53, 57, 62]), Fit { semitones: -2, retune: vec![] });
    }

    #[test]
    fn a_drop_tuning_still_needs_the_low_string() {
        assert_eq!(fits([38, 45, 50, 55, 59, 64]), Fit { semitones: 0, retune: vec![(6, -2)] });
        assert_eq!(fits([37, 44, 49, 54, 58, 63]), Fit { semitones: -1, retune: vec![(6, -2)] });
    }

    #[test]
    fn a_seven_string_tab_is_matched_from_the_top() {
        assert_eq!(fit(&STANDARD, &[35, 40, 45, 50, 55, 59, 64]), Fit { semitones: 0, retune: vec![] });
    }
}
