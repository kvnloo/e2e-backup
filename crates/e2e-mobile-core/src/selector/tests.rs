use super::*;
use crate::types::{Mixed, Rect};

fn node(depth: u32, role: &str, label: &str) -> RawNode {
    RawNode { label: (!label.is_empty()).then(|| label.to_owned()), rect: Rect { x: 0.0, y: 0.0, width: 40.0, height: 40.0 }, ..RawNode::new(0, depth, role) }
}

fn found(selector: &str, nodes: &[RawNode], platform: Platform) -> Vec<usize> {
    SelectorChain::parse(selector).unwrap_or_else(|failure| panic!("{failure}")).matches(nodes, platform)
}

fn ios(selector: &str, nodes: &[RawNode]) -> Vec<usize> {
    found(selector, nodes, Platform::Ios)
}

fn problem(selector: &str) -> String {
    let failure = SelectorChain::parse(selector).expect_err(selector);
    assert_eq!(failure.code, DriverErrorCode::InvalidArgument);
    failure.message
}

#[test]
fn every_term_must_hold_and_the_first_alternative_that_matches_wins() {
    let nodes = [
        node(0, "Button", "Save"),
        RawNode { identifier: Some("submit".into()), ..node(0, "Button", "Send") },
        node(0, "StaticText", "Save"),
        node(0, "Button", "Save"),
    ];
    assert_eq!(ios(r#"role=button label="Save""#, &nodes), [0, 3]);
    assert_eq!(ios(r#"role=button && label="Save" || id=submit"#, &nodes), [0, 3]);
    assert_eq!(ios(r#"role=button label="Gone" || identifier=submit||label=Save"#, &nodes), [1]);
    assert_eq!(ios("label=Gone || id=gone", &nodes), [0; 0]);
}

#[test]
fn values_compare_whole_and_ignore_case_and_runs_of_space() {
    let nodes = [node(0, "Button", "  Sign\n In "), node(0, "Button", "Sign In Now")];
    assert_eq!(ios(r#"LABEL="sign   in""#, &nodes), [0]);
    assert_eq!(ios("label=sign", &nodes), [0; 0]);
}

#[test]
fn quotes_hold_spaces_operators_and_escapes() {
    let cases = [
        (r#"label="a || b && c=d""#, "a || b && c=d"),
        ("label='it\"s'", "it\"s"),
        (r"label='it\'s'", "it's"),
        (r#"label="tab\there""#, "tab here"),
        (r#"label="\u0041\ud83d\ude00""#, "A😀"),
        (r#"label="C:\dir""#, r"C:\dir"),
        (r#"label="\\""#, r"\"),
        ("label=/foo/", "/foo/"),
        ("label=a~=/b", "a~=/b"),
        ("label=a&&b", "a&&b"),
        ("label=a|b", "a|b"),
    ];
    for (selector, text) in cases {
        assert_eq!(ios(selector, &[node(0, "Button", text)]), [0], "{selector}");
    }
}

#[test]
fn a_pattern_matches_part_of_the_text_as_it_is_written() {
    let nodes = [node(0, "Button", "Order 12 / Paid"), node(0, "Button", "order 7")];
    assert_eq!(ios(r"label~=/^Order \d+/", &nodes), [0]);
    assert_eq!(ios(r"label~=/^order \d+/i", &nodes), [0, 1]);
    assert_eq!(ios(r"role=button label~=/12 \/ paid$/i", &nodes), [0]);
    assert_eq!(ios(r"label~=/gone \|\| nothing/ || label~='7$'", &nodes), [1]);
    assert_eq!(ios(r"role~=/^but/", &nodes), [0, 1]);
}

#[test]
fn a_selector_that_cannot_be_read_says_why() {
    for (selector, reason) in [
        ("", "it is empty"),
        ("   ", "it is empty"),
        ("label=a ||", "a || has nothing on one side"),
        ("|| label=a", "a || has nothing on one side"),
        ("label=a && && id=b", "a && has no term before it"),
        ("&& id=b", "a && has no term before it"),
        ("label=a &&", "a && has no term after it"),
        ("label=\"a", "a \" is never closed"),
        ("label~=/a", "a / is never closed"),
        ("Save", "is not a term, which is key=value"),
        ("label", "is not a term, which is key=value"),
        ("colour=red", "\"colour\" is not a selector key"),
        ("label=", "label has no value"),
        ("visible=yes", "visible is true or false, not yes"),
        ("visible~=/true/", "visible is true or false, so it takes no pattern"),
        ("label~=foo", "is not a pattern"),
        ("label~=/a/g", "is not a pattern flag"),
        ("label~=/(/", "does not compile"),
    ] {
        assert!(problem(selector).contains(reason), "{selector}: {}", problem(selector));
    }
}

#[test]
fn flags_read_the_node_and_checked_tells_off_from_not_checkable() {
    let nodes = [
        RawNode { checked: Some(Checked::State(true)), selected: true, ..node(0, "Switch", "on") },
        RawNode { checked: Some(Checked::State(false)), enabled: false, ..node(0, "Switch", "off") },
        RawNode { checked: Some(Checked::Mixed(Mixed::Mixed)), focused: true, ..node(0, "Switch", "some") },
        RawNode { rect: Rect::default(), ..node(0, "Button", "nowhere") },
        RawNode { rect: Rect::default(), hittable: true, ..node(0, "Button", "tappable") },
    ];
    assert_eq!(ios("checked", &nodes), [0]);
    assert_eq!(ios("checked=false", &nodes), [1]);
    assert_eq!(ios("selected=\"TRUE\"", &nodes), [0]);
    assert_eq!(ios("enabled=false", &nodes), [1]);
    assert_eq!(ios("focused", &nodes), [2]);
    assert_eq!(ios("hidden", &nodes), [3]);
    assert_eq!(ios("role=button visible", &nodes), [4]);
    assert_eq!(ios("hittable", &nodes), [4]);
}

#[test]
fn text_is_the_first_of_label_value_and_identifier_that_is_not_blank() {
    let nodes = [
        RawNode { value: Some("typed".into()), identifier: Some("field".into()), placeholder: Some("Email".into()), ..node(0, "TextField", " ") },
        RawNode { identifier: Some("only".into()), ..node(0, "Other", "") },
    ];
    assert_eq!(ios("text=typed", &nodes), [0]);
    assert_eq!(ios("text=only", &nodes), [1]);
    assert_eq!(ios("text=field", &nodes), [0; 0]);
    assert_eq!(ios("value=typed id=field placeholder=email", &nodes), [0]);
    assert_eq!(ios(r#"value="""#, &nodes), [1], "an empty value is one that is not there");
}

#[test]
fn a_role_answers_to_its_kind_and_to_the_platforms_own_names() {
    let android =
        [node(0, "android.widget.EditText", ""), node(0, "androidx.appcompat.widget.AppCompatImageButton", ""), node(0, "android.widget.TextView", "")];
    for (role, position) in [("text-field", 0), ("edittext", 0), ("appcompatimagebutton", 1), ("text", 2), ("textview", 2)] {
        assert_eq!(found(&format!("role={role}"), &android, Platform::Android), [position], "{role}");
    }
    let apple = [node(0, "XCUIElementTypeStaticText", ""), node(0, "SecureTextField", ""), node(0, "AXSwitch", ""), node(0, "", "")];
    for (role, position) in [("text", 0), ("statictext", 0), ("securetextfield", 1), ("switch", 2), ("element", 3)] {
        assert_eq!(ios(&format!("role={role}"), &apple), [position], "{role}");
    }
}

#[test]
fn what_the_app_says_of_a_node_comes_before_its_class() {
    let nodes = [
        RawNode { role_description: Some("Radio  Button".into()), ..node(0, "Other", "") },
        RawNode { heading: true, ..node(0, "StaticText", "") },
        RawNode { editable: Some(true), ..node(0, "Other", "") },
        RawNode { editable: Some(false), ..node(0, "TextView", "") },
    ];
    assert_eq!(ios("role=radio", &nodes), [0]);
    assert_eq!(ios("role=heading", &nodes), [1]);
    assert_eq!(ios("role=text-field", &nodes), [2]);
    assert_eq!(ios("editable", &nodes), [2]);
}

#[test]
fn a_button_in_a_tab_bar_is_a_tab() {
    let nodes = [
        node(0, "TabBar", ""),
        node(1, "Other", ""),
        node(2, "Button", "Home"),
        node(1, "Cell", ""),
        node(2, "Button", "Badge"),
        node(0, "Button", "Compose"),
        RawNode { subrole: Some("_UITabButton".into()), ..node(0, "Button", "Search") },
    ];
    assert_eq!(ios("role=tab", &nodes), [2, 6]);
    assert_eq!(ios("role=button", &nodes), [2, 4, 5, 6], "a tab still answers to its class");
}

#[test]
fn a_selector_with_letters_past_ascii_never_panics() {
    let nodes = [node(0, "AXé", "Żółw"), node(0, "AXCUIElementTypeé", "ß")];
    assert_eq!(ios("label=żółw", &nodes), [0]);
    assert_eq!(ios("role=é", &nodes), [0]);
    assert!(SelectorChain::parse(r#"label="\u00é""#).is_ok());
}
