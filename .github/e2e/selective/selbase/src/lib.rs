/// What `seltop` prints first. Reading the variable at compile time makes this
/// crate one that Cargo compiles again when the variable changes, although
/// nothing in a checkout says so.
pub fn greeting() -> &'static str {
    option_env!("SELBASE_GREETING").unwrap_or("selbase")
}
