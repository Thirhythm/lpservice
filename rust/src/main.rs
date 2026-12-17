use std::process::ExitCode;
use std::time::Duration;

use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

use lpservice::blocking;
use lpservice::config::load_config;
use lpservice::http::build_router;
use lpservice::mails::MAIL_CLEANUP_INTERVAL_SECONDS;
use lpservice::state::AppState;

#[tokio::main]
async fn main() -> ExitCode {
    let _ = dotenvy::dotenv();

    let config = match load_config() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::FAILURE;
        }
    };

    init_tracing();

    let state = match AppState::new(config) {
        Ok(state) => state,
        Err(error) => {
            tracing::error!(error = %error, "failed to initialize application state");
            return ExitCode::FAILURE;
        }
    };

    let address = format!("{}:{}", state.config.host, state.config.port);
    let listener = match TcpListener::bind(&address).await {
        Ok(listener) => listener,
        Err(error) => {
            tracing::error!(error = %error, %address, "failed to bind listener");
            return ExitCode::FAILURE;
        }
    };

    tracing::info!(%address, "lpservice listening");
    spawn_mail_cleanup(state.clone());
    let app = build_router(state.clone());
    if let Err(error) = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
    {
        tracing::error!(error = %error, "server error");
        return ExitCode::FAILURE;
    }

    if let Err(error) = state.save_hash_cache() {
        tracing::error!(error = %error, "failed to save SHA256 cache");
    }
    tracing::info!("shutdown complete");
    ExitCode::SUCCESS
}

fn spawn_mail_cleanup(state: AppState) {
    tokio::spawn(async move {
        let interval = Duration::from_secs(MAIL_CLEANUP_INTERVAL_SECONDS);
        let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
        loop {
            ticker.tick().await;
            let mails = state.mails.clone();
            match blocking::run(move || mails.purge_expired()).await {
                Ok(removed) if removed > 0 => {
                    tracing::info!(removed, "purged expired mails");
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::error!(error = %error, "failed to purge expired mails");
                }
            }
        }
    });
}

fn init_tracing() {
    let level = std::env::var("LOG_LEVEL").unwrap_or_else(|_| "info".to_string());
    let filter = EnvFilter::try_new(level).unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .json()
        .with_env_filter(filter)
        .with_writer(std::io::stdout)
        .try_init();
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received");
}
