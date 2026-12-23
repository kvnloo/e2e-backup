//! The selectors `screen.locator()` takes, such as `role=button label="Save" || id=submit`.
//!
//! The grammar and the matching follow agent-device's `parseSelectorChain` and `listSelectorChainMatches`, so a selector
//! written for them keeps its meaning. A chain is alternatives joined by `||`; the first one that matches any node wins,
//! with every node it matches. An alternative is terms, all of which must hold: `key=value`, or a bare key such as
//! `visible`. Values compare whole, without case and with runs of whitespace as one space.
//!
//! Four things are added, each spelled in a way that was an error before: `&&` between terms, `key~=/pattern/flags` (or
//! `key~="pattern"`) for a regular expression that may match part of the text as it is written, the key `placeholder`,
//! and `identifier` as another name for `id`.

use crate::types::{Checked, DriverErrorCode, DriverFailure, Outcome, Platform, RawNode};
use regex::{Regex, RegexBuilder};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextKey {
    Id,
    Role,
    Text,
    Label,
    Value,
    Placeholder,
    AppName,
    WindowTitle,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlagKey {
    Visible,
    Hidden,
    Editable,
    Selected,
    Checked,
    Focused,
    Enabled,
    Hittable,
}

#[derive(Clone, Copy)]
enum Key {
    Text(TextKey),
    Flag(FlagKey),
}

impl Key {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "id" | "identifier" => Self::Text(TextKey::Id),
            "role" => Self::Text(TextKey::Role),
            "text" => Self::Text(TextKey::Text),
            "label" => Self::Text(TextKey::Label),
            "value" => Self::Text(TextKey::Value),
            "placeholder" => Self::Text(TextKey::Placeholder),
            "appname" => Self::Text(TextKey::AppName),
            "windowtitle" => Self::Text(TextKey::WindowTitle),
            "visible" => Self::Flag(FlagKey::Visible),
            "hidden" => Self::Flag(FlagKey::Hidden),
            "editable" => Self::Flag(FlagKey::Editable),
            "selected" => Self::Flag(FlagKey::Selected),
            "checked" => Self::Flag(FlagKey::Checked),
            "focused" => Self::Flag(FlagKey::Focused),
            "enabled" => Self::Flag(FlagKey::Enabled),
            "hittable" => Self::Flag(FlagKey::Hittable),
            _ => return None,
        })
    }
}

#[derive(Clone, Debug)]
enum Term {
    /// The value is normalized.
    Equals(TextKey, String),
    Matches(TextKey, Regex),
    Is(FlagKey, bool),
}

/// A parsed chain, which any number of snapshots can be matched against.
#[derive(Clone, Debug)]
pub struct SelectorChain {
    alternatives: Vec<Vec<Term>>,
}

impl SelectorChain {
    pub fn parse(raw: &str) -> Outcome<Self> {
        let parts = alternatives(raw).map_err(|problem| invalid(raw, &problem))?;
        let alternatives = parts.iter().map(|part| parse_alternative(part)).collect::<Result<_, _>>().map_err(|problem| invalid(raw, &problem))?;
        Ok(Self { alternatives })
    }

    /// The positions in `nodes` of every node the winning alternative matches, in order; empty when none matches.
    pub fn matches(&self, nodes: &[RawNode], platform: Platform) -> Vec<usize> {
        let tree = Tree { nodes, platform };
        for terms in &self.alternatives {
            let found: Vec<usize> = (0..nodes.len()).filter(|position| terms.iter().all(|term| tree.holds(*position, term))).collect();
            if !found.is_empty() {
                return found;
            }
        }
        Vec::new()
    }
}

fn invalid(raw: &str, problem: &str) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::InvalidArgument, format!("invalid selector {raw:?}: {problem}"))
        .with_hint("write terms such as role=button label=\"Save\", and join alternatives with ||")
}

/// Walks a selector and tells which characters are literal text: inside quotes, or inside the `/pattern/` of `~=`.
struct Scanner {
    chars: Vec<char>,
    at: usize,
    inside: Option<char>,
    escaped: bool,
}

impl Scanner {
    fn new(text: &str) -> Self {
        Self { chars: text.chars().collect(), at: 0, inside: None, escaped: false }
    }

    /// The next character, and whether it is literal. The marks around a literal are part of it.
    fn next(&mut self) -> Option<(char, bool)> {
        let char = *self.chars.get(self.at)?;
        let opens_pattern = char == '/' && self.follows_match_operator();
        let was_inside = self.inside.is_some();
        if !self.escaped {
            match self.inside {
                Some(mark) if mark == char => self.inside = None,
                None if matches!(char, '"' | '\'') || opens_pattern => self.inside = Some(char),
                _ => {}
            }
        }
        self.escaped = char == '\\' && !self.escaped;
        self.at += 1;
        Some((char, was_inside || self.inside.is_some()))
    }

    /// Whether a term's own `key~=` ends right here, not a `~=` further into its value.
    fn follows_match_operator(&self) -> bool {
        let Some(before) = self.chars[..self.at].strip_suffix(&['~', '=']) else { return false };
        let key = before.iter().rev().take_while(|char| char.is_alphabetic()).count();
        let start = &before[..before.len() - key];
        key > 0 && (start.last().is_none_or(|char| is_space(*char)) || start.ends_with(&['|', '|']))
    }

    fn next_is(&self, char: char) -> bool {
        self.chars.get(self.at) == Some(&char)
    }
}

fn alternatives(raw: &str) -> Result<Vec<String>, String> {
    let mut parts = vec![String::new()];
    let mut scanner = Scanner::new(raw);
    while let Some((char, literal)) = scanner.next() {
        if !literal && char == '|' && scanner.next_is('|') {
            scanner.next();
            parts.push(String::new());
        } else {
            parts.last_mut().expect("there is always a last part").push(char);
        }
    }
    if parts.iter().all(|part| is_blank(part)) && parts.len() == 1 {
        return Err("it is empty".into());
    }
    if parts.iter().any(|part| is_blank(part)) {
        return Err("a || has nothing on one side".into());
    }
    Ok(parts)
}

fn parse_alternative(text: &str) -> Result<Vec<Term>, String> {
    let mut words = vec![String::new()];
    let mut scanner = Scanner::new(text);
    while let Some((char, literal)) = scanner.next() {
        if !literal && is_space(char) {
            words.push(String::new());
        } else {
            words.last_mut().expect("there is always a last word").push(char);
        }
    }
    if let Some(mark) = scanner.inside {
        return Err(format!("a {mark} is never closed"));
    }
    let mut terms = Vec::new();
    let mut joined = true;
    for word in words.iter().filter(|word| !word.is_empty()) {
        if word == "&&" {
            if joined {
                return Err("a && has no term before it".into());
            }
            joined = true;
            continue;
        }
        joined = false;
        terms.push(parse_term(word)?);
    }
    if joined {
        return Err("a && has no term after it".into());
    }
    Ok(terms)
}

fn parse_term(word: &str) -> Result<Term, String> {
    let Some((name, value)) = word.split_once('=') else {
        return match Key::parse(&word.to_lowercase()) {
            Some(Key::Flag(key)) => Ok(Term::Is(key, true)),
            _ => Err(format!("{word:?} is not a term, which is key=value")),
        };
    };
    let name = name.to_lowercase();
    let (name, pattern) = match name.strip_suffix('~') {
        Some(name) => (name, true),
        None => (name.as_str(), false),
    };
    let key = Key::parse(name).ok_or_else(|| format!("{name:?} is not a selector key"))?;
    if value.is_empty() {
        return Err(format!("{name} has no value"));
    }
    match key {
        Key::Text(key) if pattern => Ok(Term::Matches(key, parse_pattern(value)?)),
        Key::Text(key) => Ok(Term::Equals(key, normalize(&unquote(value)))),
        Key::Flag(_) if pattern => Err(format!("{name} is true or false, so it takes no pattern")),
        Key::Flag(key) => match unquote(value).to_lowercase().as_str() {
            "true" => Ok(Term::Is(key, true)),
            "false" => Ok(Term::Is(key, false)),
            _ => Err(format!("{name} is true or false, not {value}")),
        },
    }
}

/// `/pattern/flags` with JavaScript's `i`, `m`, `s`, and `u`, or a quoted pattern with no flags. The syntax inside is the
/// `regex` crate's: no lookaround and no backreferences, and a match time that stays linear in the text.
fn parse_pattern(value: &str) -> Result<Regex, String> {
    let slashed = value.strip_prefix('/').and_then(|rest| rest.rsplit_once('/'));
    let (pattern, flags) =
        slashed.or_else(|| quoted(value).map(|pattern| (pattern, ""))).ok_or_else(|| format!("{value} is not a pattern: write /pattern/ or a quoted one"))?;
    let mut builder = RegexBuilder::new(pattern);
    for flag in flags.chars() {
        match flag {
            'i' => builder.case_insensitive(true),
            'm' => builder.multi_line(true),
            's' => builder.dot_matches_new_line(true),
            'u' => &mut builder,
            _ => return Err(format!("{flag:?} is not a pattern flag; use i, m, s, or u")),
        };
    }
    builder.build().map_err(|error| format!("the pattern {value} does not compile: {error}"))
}

/// What is between a pair of quotes that wraps the whole value.
fn quoted(value: &str) -> Option<&str> {
    ['"', '\''].into_iter().find_map(|quote| value.strip_prefix(quote)?.strip_suffix(quote))
}

/// A quoted value with its escapes read, or an unquoted one as it is.
fn unquote(value: &str) -> String {
    let Some(inner) = quoted(value) else { return value.to_owned() };
    // UTF-16, so the two \u escapes of a character past the basic plane join.
    let mut units: Vec<u16> = Vec::new();
    let mut rest = inner;
    while let Some(char) = rest.chars().next() {
        let (read, length) = escape(rest).unwrap_or((Escape::Char(char), char.len_utf8()));
        match read {
            Escape::Char(char) => units.extend(char.encode_utf16(&mut [0; 2]).iter()),
            Escape::Unit(unit) => units.push(unit),
        }
        rest = &rest[length..];
    }
    String::from_utf16_lossy(&units)
}

enum Escape {
    Char(char),
    Unit(u16),
}

/// The escape `text` starts with, and its length. A backslash before anything else stands for itself.
fn escape(text: &str) -> Option<(Escape, usize)> {
    let after = text.strip_prefix('\\')?;
    let char = match after.chars().next()? {
        'b' => '\u{8}',
        'f' => '\u{c}',
        'n' => '\n',
        'r' => '\r',
        't' => '\t',
        same @ ('"' | '\'' | '\\' | '/') => same,
        'u' => {
            let digits = after.get(1..5).filter(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit()))?;
            return Some((Escape::Unit(u16::from_str_radix(digits, 16).ok()?), 6));
        }
        _ => return None,
    };
    Some((Escape::Char(char), 2))
}

/// JavaScript's `\s`.
fn is_space(char: char) -> bool {
    char == '\u{feff}' || (char.is_whitespace() && char != '\u{85}')
}

fn is_blank(text: &str) -> bool {
    text.chars().all(is_space)
}

/// How two texts compare: trimmed, in lower case, and with each run of whitespace as one space.
fn normalize(text: &str) -> String {
    let lower = text.to_lowercase();
    lower.split(is_space).filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ")
}

struct Tree<'a> {
    nodes: &'a [RawNode],
    platform: Platform,
}

impl Tree<'_> {
    fn holds(&self, position: usize, term: &Term) -> bool {
        let node = &self.nodes[position];
        match term {
            Term::Equals(TextKey::Role, wanted) => self.roles(position).iter().any(|role| normalize(role) == *wanted),
            Term::Equals(key, wanted) => normalize(text_of(node, *key)) == *wanted,
            Term::Matches(TextKey::Role, pattern) => self.roles(position).iter().any(|role| pattern.is_match(role)),
            Term::Matches(key, pattern) => pattern.is_match(text_of(node, *key)),
            Term::Is(FlagKey::Checked, wanted) => node.checked == Some(Checked::State(*wanted)),
            Term::Is(key, wanted) => self.flag(node, *key) == *wanted,
        }
    }

    fn flag(&self, node: &RawNode, key: FlagKey) -> bool {
        let visible = node.hittable || !node.rect.is_empty();
        match key {
            FlagKey::Visible => visible,
            FlagKey::Hidden => !visible,
            FlagKey::Editable => node.enabled && node.editable.unwrap_or_else(|| takes_text(&node.role, self.platform)),
            FlagKey::Selected => node.selected,
            FlagKey::Checked => node.checked == Some(Checked::State(true)),
            FlagKey::Focused => node.focused,
            FlagKey::Enabled => node.enabled,
            FlagKey::Hittable => node.hittable,
        }
    }

    /// Every name a node's role answers to: its kind (`text-field`), the platform's own spelling of it, and its class with
    /// no package (`edittext`).
    fn roles(&self, position: usize) -> [String; 3] {
        let role = role_or_element(&self.nodes[position]);
        [self.kind(position), plain_spelling(role), short_class(role)]
    }

    /// What a node is, in one word both platforms share.
    fn kind(&self, position: usize) -> String {
        let node = &self.nodes[position];
        let class_kind = self.class_kind(position);
        if node.editable == Some(true) {
            return class_kind.filter(|kind| matches!(*kind, "text-field" | "text-view" | "search" | "combobox")).unwrap_or("text-field").to_owned();
        }
        if node.heading {
            return "heading".to_owned();
        }
        let described = node.role_description.as_deref().and_then(described_kind);
        described.or(class_kind).map_or_else(|| plain_spelling(role_or_element(node)), str::to_owned)
    }

    fn class_kind(&self, position: usize) -> Option<&'static str> {
        let node = &self.nodes[position];
        let class = without_prefix(role_or_element(node));
        let kind = if self.platform == Platform::Android {
            match class.rsplit('.').next().unwrap_or_default() {
                "textview" => Some("text"),
                class => kind_of_class(class),
            }
        } else {
            kind_of_class(&class)
        };
        let tab = || matches!(node.subrole.as_deref(), Some("_UITabButton" | "UITabBarButton")) || self.sits_in_tabs(position);
        if kind == Some("button") && tab() { Some("tab") } else { kind }
    }

    /// Whether only layout stands between a button and the tab bar or segmented control around it.
    fn sits_in_tabs(&self, position: usize) -> bool {
        if without_prefix(&self.nodes[position].role) != "button" {
            return false;
        }
        let mut depth = self.nodes[position].depth;
        for node in self.nodes[..position].iter().rev() {
            if node.depth >= depth {
                continue;
            }
            depth = node.depth;
            match without_prefix(&node.role).as_str() {
                "tabbar" | "segmentedcontrol" => return true,
                "other" | "group" => {}
                _ => return false,
            }
        }
        false
    }
}

fn text_of(node: &RawNode, key: TextKey) -> &str {
    match key {
        TextKey::Id => node.identifier.as_deref(),
        TextKey::Role => Some(node.role.as_str()),
        TextKey::Text => [&node.label, &node.value, &node.identifier].into_iter().filter_map(|text| text.as_deref()).find(|text| !is_blank(text)),
        TextKey::Label => node.label.as_deref(),
        TextKey::Value => node.value.as_deref(),
        TextKey::Placeholder => node.placeholder.as_deref(),
        TextKey::AppName => node.app_name.as_deref(),
        TextKey::WindowTitle => node.window_title.as_deref(),
    }
    .unwrap_or_default()
}

fn role_or_element(node: &RawNode) -> &str {
    if node.role.is_empty() { "Element" } else { &node.role }
}

/// A class in lower case, without XCTest's `XCUIElementType`.
fn without_prefix(class: &str) -> String {
    class.trim().to_lowercase().replace("xcuielementtype", "")
}

/// A class name alone, in lower case: no package, and no `XCUIElementType` or `AX` before it.
fn short_class(class: &str) -> String {
    let lower = without_prefix(class);
    let lower = lower.strip_prefix("ax").filter(|_| class.trim().starts_with("AX")).unwrap_or(&lower);
    lower.rsplit(['.', '/']).next().unwrap_or_default().to_owned()
}

fn is_android_class(class: &str) -> bool {
    class.contains('.') && ["android.", "androidx.", "com."].iter().any(|package| class.starts_with(package))
}

/// Whether a class takes text, for a node whose platform did not say.
fn takes_text(class: &str, platform: Platform) -> bool {
    let class = short_class(class);
    let kinds: &[&str] = match platform {
        Platform::Android => &["edittext", "autocompletetextview"],
        Platform::Ios => &["textfield", "securetextfield", "searchfield", "textview", "textarea"],
    };
    class.is_empty() || (platform == Platform::Ios && class == "search") || kinds.iter().any(|kind| class.contains(kind))
}

/// The older spelling of a role, which selectors written before the kinds still use.
fn plain_spelling(class: &str) -> String {
    let android = is_android_class(class);
    let mut name = class.to_lowercase().replace("xcuielementtype", "");
    if name.contains('.') {
        for package in ["android.widget.", "android.view.", "android.webkit.", "androidx.", "com.google.android.", "com.android."] {
            if let Some(rest) = name.strip_prefix(package) {
                name = rest.to_owned();
            }
        }
        if android && let Some((_, last)) = name.rsplit_once('.') {
            name = last.to_owned();
        }
    }
    let spelled = match name.as_str() {
        "" => "element",
        "textview" if android => "text",
        "textview" | "textarea" => "text-view",
        "navigationbar" => "navigation-bar",
        "tabbar" => "tab-bar",
        "imagebutton" => "button",
        "statictext" | "checkedtextview" => "text",
        "textbox" | "textfield" | "edittext" => "text-field",
        "imageview" => "image",
        "framelayout" | "linearlayout" | "relativelayout" | "constraintlayout" | "viewgroup" | "view" => "group",
        "listview" | "recyclerview" => "list",
        "collectionview" => "collection",
        "searchfield" => "search",
        "activityindicator" => "activity-indicator",
        "progressindicator" => "progress-indicator",
        "segmentedcontrol" => "segmented-control",
        "menuitem" => "menu-item",
        "scrollarea" | "scrollview" | "nestedscrollview" => "scroll-area",
        _ => return name,
    };
    spelled.to_owned()
}

/// The kind an app's own description of a role names.
fn described_kind(description: &str) -> Option<&'static str> {
    Some(match normalize(description).as_str() {
        "link" => "link",
        "alert" => "alert",
        "checkbox" => "checkbox",
        "combo box" => "combobox",
        "menu" => "menu",
        "menu bar" => "menu-bar",
        "menu item" => "menu-item",
        "progress bar" => "progress-indicator",
        "radio button" => "radio",
        "radio group" => "radiogroup",
        "scroll bar" => "scrollbar",
        "spin button" => "spinbutton",
        "switch" => "switch",
        "tab" => "tab",
        "tab list" => "tab-bar",
        "timer" => "timer",
        "tool bar" => "toolbar",
        "heading" | "header" => "heading",
        _ => return None,
    })
}

/// The kind of a class in lower case, with no package.
fn kind_of_class(class: &str) -> Option<&'static str> {
    Some(match class {
        "application" | "axapplication" => "application",
        "window" | "axwindow" | "axfloatingwindow" | "axsystemfloatingwindow" => "window",
        "button" | "axbutton" | "imagebutton" | "materialbutton" | "appcompatbutton" | "voicedictationbutton" => "button",
        "statictext" | "text" | "label" | "checkedtextview" | "rctparagraphcomponentview" | "axstatictext" => "text",
        "textbox"
        | "textfield"
        | "securetextfield"
        | "edittext"
        | "reactedittext"
        | "textinputedittext"
        | "appcompatedittext"
        | "autocompletetextview"
        | "multiautocompletetextview"
        | "axtextfield" => "text-field",
        "textview" | "textarea" | "axtextarea" => "text-view",
        "searchfield" | "searchview" | "searchbox" | "search" => "search",
        "switch" | "switchcompat" | "switchmaterial" | "togglebutton" => "switch",
        "checkbox" | "materialcheckbox" | "axcheckbox" => "checkbox",
        "radio" | "radiobutton" | "axradiobutton" => "radio",
        "slider" | "seekbar" | "appcompatseekbar" | "axslider" => "slider",
        "combobox" | "spinner" | "axcombobox" => "combobox",
        "spinbutton" | "stepper" | "numberpicker" => "spinbutton",
        "picker" => "picker",
        "tab" | "bottomnavigationitemview" | "tablayout$tabview" => "tab",
        "tabbar" | "tablist" | "tablayout" | "tabwidget" | "tabhost" | "bottomnavigationview" => "tab-bar",
        "segmentedcontrol" => "segmented-control",
        "heading" => "heading",
        "link" | "axlink" => "link",
        "image" | "img" | "imageview" | "aximage" => "image",
        "group" | "view" | "viewgroup" | "framelayout" | "linearlayout" | "relativelayout" | "constraintlayout" => "group",
        "list" | "listview" | "abslistview" | "recyclerview" | "gridview" | "axlist" => "list",
        "listitem" => "list-item",
        "collectionview" => "collection",
        "cell" | "axcell" => "cell",
        "row" => "row",
        "table" | "axtable" => "table",
        "scrollview" | "horizontalscrollview" | "nestedscrollview" | "scrollarea" | "axscrollarea" => "scroll-area",
        "scrollbar" | "axscrollbar" => "scrollbar",
        "tree" | "axoutline" => "tree",
        "treeitem" => "tree-item",
        "navigationbar" => "navigation-bar",
        "toolbar" | "axtoolbar" => "toolbar",
        "menu" | "menulistpopup" | "axmenu" => "menu",
        "menubar" | "axmenubar" => "menu-bar",
        "menuitem" | "menubaritem" | "axmenuitem" | "axmenubaritem" => "menu-item",
        "alert" | "alertdialog" => "alert",
        "dialog" | "bottomsheetdialog" | "axdialog" | "axsystemdialog" => "dialog",
        "sheet" | "axsheet" => "sheet",
        "activityindicator" => "activity-indicator",
        "progressindicator" | "progressbar" => "progress-indicator",
        "statusbar" | "status" => "status",
        "webview" => "webview",
        "document" | "axwebarea" => "document",
        "keyboard" | "softinputwindow" => "keyboard",
        "key" | "keyboard$key" => "key",
        "form" => "form",
        "paragraph" => "paragraph",
        "option" => "option",
        "note" => "note",
        "separator" => "separator",
        "tooltip" => "tooltip",
        "timer" => "timer",
        "audio" => "audio",
        "video" => "video",
        "footnote" => "footnote",
        "titlebar" => "title-bar",
        "dateeditor" => "date-editor",
        "radiogroup" => "radiogroup",
        _ => return None,
    })
}

#[cfg(test)]
mod tests;
