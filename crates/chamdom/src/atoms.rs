use std::collections::HashMap;

#[derive(Default)]
pub struct Atoms {
    ids: HashMap<Box<str>, u32>,
    names: Vec<Box<str>>,
}

impl Atoms {
    pub fn intern(&mut self, name: &str) -> u32 {
        if let Some(&id) = self.ids.get(name) {
            return id;
        }
        let id = u32::try_from(self.names.len()).expect("more than u32::MAX atoms");
        self.names.push(name.into());
        self.ids.insert(name.into(), id);
        id
    }

    pub fn name(&self, id: u32) -> &str {
        &self.names[id as usize]
    }
}
