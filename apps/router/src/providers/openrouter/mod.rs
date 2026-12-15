mod attribution;
mod forward;
mod models;

pub use attribution::{apply_attribution, resolve_outbound_header, AttributionDefaults};
pub use forward::{
    authorized_attributed_post, authorized_attributed_post_bytes,
    authorized_attributed_post_bytes_with_hints,
};
pub use models::{
    fetch_models, fetch_models_with_limit, models_from_bytes, models_from_json, FetchModelsError,
    OpenRouterModel, OpenRouterModels, DEFAULT_MODELS_URL, MAX_MODELS_BYTES,
};
