use html5ever::{Namespace, QualName, local_name, ns};
use url::Url;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SanitizerName {
    pub name: String,
    pub namespace: Option<String>,
}

impl SanitizerName {
    fn is(&self, local: &str, namespace: &Namespace) -> bool {
        self.name == local && self.namespace.as_deref().unwrap_or("") == &**namespace
    }
}

#[derive(Clone, Debug)]
pub struct SanitizerElement {
    pub name: SanitizerName,
    pub attributes: Option<Vec<SanitizerName>>,
    pub remove_attributes: Option<Vec<SanitizerName>>,
}

#[derive(Clone, Debug, Default)]
pub struct Sanitizer {
    pub elements: Option<Vec<SanitizerElement>>,
    pub remove_elements: Vec<SanitizerName>,
    pub replace_with_children_elements: Vec<SanitizerName>,
    pub attributes: Option<Vec<SanitizerName>>,
    pub remove_attributes: Vec<SanitizerName>,
    pub processing_instructions: Option<Vec<String>>,
    pub remove_processing_instructions: Vec<String>,
    pub comments: bool,
    pub data_attributes: bool,
    pub javascript_urls: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum SanitizerAction {
    Keep,
    ReplaceWithChildren,
    Remove,
}

fn contains(list: &[SanitizerName], name: &QualName) -> bool {
    list.iter().any(|item| item.is(&name.local, &name.ns))
}

fn contains_javascript_url(value: &str) -> bool {
    Url::parse(value).is_ok_and(|url| url.scheme() == "javascript")
}

fn is_navigating_url_attribute(element: &QualName, attribute: &QualName) -> bool {
    if element.ns == ns!(html) && attribute.ns == ns!() {
        return matches!(
            (&element.local, &attribute.local),
            (
                &local_name!("a") | &local_name!("area"),
                &local_name!("href")
            ) | (&local_name!("form"), &local_name!("action"))
                | (
                    &local_name!("input") | &local_name!("button"),
                    &local_name!("formaction")
                )
        );
    }
    element.ns == ns!(svg)
        && element.local == local_name!("a")
        && attribute.local == local_name!("href")
        && (attribute.ns == ns!() || attribute.ns == ns!(xlink))
}

impl Sanitizer {
    pub fn action(&self, name: &QualName) -> SanitizerAction {
        if contains(&self.replace_with_children_elements, name) {
            return SanitizerAction::ReplaceWithChildren;
        }
        let removed = match &self.elements {
            Some(elements) => !elements
                .iter()
                .any(|element| element.name.is(&name.local, &name.ns)),
            None => contains(&self.remove_elements, name),
        };
        if removed {
            SanitizerAction::Remove
        } else {
            SanitizerAction::Keep
        }
    }

    pub fn allows_processing_instruction(&self, target: &str) -> bool {
        match &self.processing_instructions {
            Some(list) => list.iter().any(|item| item == target),
            None => !self
                .remove_processing_instructions
                .iter()
                .any(|item| item == target),
        }
    }

    pub fn allows_attribute(&self, attribute: &QualName, value: &str, element: &QualName) -> bool {
        let local = self.elements.as_ref().and_then(|elements| {
            elements
                .iter()
                .find(|item| item.name.is(&element.local, &element.ns))
        });
        let local_attributes = local.and_then(|item| item.attributes.as_deref());
        if local
            .and_then(|item| item.remove_attributes.as_deref())
            .is_some_and(|list| contains(list, attribute))
        {
            return false;
        }
        if let Some(attributes) = &self.attributes {
            let data = self.data_attributes
                && attribute.ns == ns!()
                && attribute.local.starts_with("data-");
            if !contains(attributes, attribute)
                && !local_attributes.is_some_and(|list| contains(list, attribute))
                && !data
            {
                return false;
            }
        } else if let Some(list) = local_attributes {
            if !contains(list, attribute) {
                return false;
            }
        } else if contains(&self.remove_attributes, attribute) {
            return false;
        }
        if self.javascript_urls {
            return true;
        }
        if is_navigating_url_attribute(element, attribute) && contains_javascript_url(value) {
            return false;
        }
        if element.ns == ns!(mathml)
            && attribute.local == local_name!("href")
            && (attribute.ns == ns!() || attribute.ns == ns!(xlink))
            && contains_javascript_url(value)
        {
            return false;
        }
        let animating = element.ns == ns!(svg)
            && matches!(
                element.local,
                local_name!("animate") | local_name!("animateTransform") | local_name!("set")
            )
            && attribute.ns == ns!()
            && attribute.local == local_name!("attributeName");
        !(animating && (value == "href" || value == "xlink:href"))
    }
}
