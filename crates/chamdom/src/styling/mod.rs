mod cache;
mod computed;
mod element;
mod restyle;
mod setup;

pub(crate) use cache::{DocumentStyle, ShadowStyle};
pub(crate) use computed::parse_pseudo;
pub use computed::pseudo_element_name;
pub(crate) use element::{StyleSlot, opaque_element};
pub(crate) use setup::{DEFAULT_VIEWPORT, enable_preferences, make_device, user_agent_guard};
