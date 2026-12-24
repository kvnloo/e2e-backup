//! What a field did with the text that was typed into it, as far as its value tells.

use crate::types::DriverFailure;

/// What a field shows next to the text it should hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kept<'a> {
    /// All of the text, or the form the app gives it.
    Whole,
    /// Its start, and what did not follow: the field is full, or lost the last keys.
    Start(&'a str),
    /// Only some of it, or all of it in another order.
    Part,
}

#[derive(PartialEq)]
enum Kind {
    Letter,
    Digit,
    Space,
    Sign,
}

fn kind(char: char) -> Kind {
    match char {
        _ if char.is_alphabetic() => Kind::Letter,
        _ if char.is_numeric() => Kind::Digit,
        _ if char.is_whitespace() => Kind::Space,
        _ => Kind::Sign,
    }
}

pub fn kept<'a>(shown: &str, text: &'a str) -> Kept<'a> {
    let mut rest: Vec<char> = text.chars().collect();
    // A character that nobody typed is the app's own, and so is the form of the whole text.
    if !shown.chars().all(|char| rest.iter().position(|typed| *typed == char).map(|at| rest.remove(at)).is_some()) {
        return Kept::Whole;
    }
    // A field for digits drops every space and sign, and a lost key is one of a kind that is still there.
    let takes = |char: char| shown.chars().any(|other| kind(other) == kind(char));
    let mut shown = shown.chars().peekable();
    for (at, char) in text.char_indices() {
        match shown.peek() {
            Some(next) if *next == char => drop(shown.next()),
            _ if !takes(char) => {}
            None => return Kept::Start(&text[at..]),
            Some(_) => return Kept::Part,
        }
    }
    Kept::Whole
}

/// The text did not arrive whole, though it was typed slowly too.
pub fn incomplete(label: &str) -> DriverFailure {
    DriverFailure::engine(format!("{label}: the field kept only a part of the text, and did so again when it was typed slowly"))
        .with_hint("check what the field accepts, and fill it with that")
        .delivered()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lost_key_is_told_from_a_full_field_and_from_the_form_an_app_gives_the_text() {
        let whole = [("tester", "tester"), ("(555) 123", "555123"), ("NEW", "new"), ("555123", "(555) 123"), ("123", "abc 1-2-3"), ("anna", "anna  ")];
        for (shown, text) in whole {
            assert_eq!(kept(shown, text), Kept::Whole, "{shown} of {text}");
        }
        assert_eq!([kept("1234", "123456"), kept("555123", "(555) 123-45")], [Kept::Start("56"), Kept::Start("45")]);
        for (shown, text) in [("tster", "tester"), ("ester", "tester"), ("tesetr", "tester"), ("124", "1234"), ("ab c", "a b c")] {
            assert_eq!(kept(shown, text), Kept::Part, "{shown} of {text}");
        }
    }
}
