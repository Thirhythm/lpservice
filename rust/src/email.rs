use async_trait::async_trait;
use lettre::transport::smtp::authentication::Credentials;
use lettre::transport::smtp::client::{Tls, TlsParameters};
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};

use crate::config::MailConfig;
use crate::verification::VerificationPurpose;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailSendError {
    pub message: String,
}

impl MailSendError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for MailSendError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for MailSendError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerificationMail {
    pub to: String,
    pub code: String,
    pub purpose: VerificationPurpose,
    pub minutes: u32,
    pub site_name: String,
}

#[async_trait]
pub trait MailSender: Send + Sync {
    fn configured(&self) -> bool;

    async fn send_verification_code(&self, message: &VerificationMail)
        -> Result<(), MailSendError>;
}

pub struct SmtpMailSender {
    transport: AsyncSmtpTransport<Tokio1Executor>,
    from: String,
}

impl SmtpMailSender {
    /// Port 465 uses implicit TLS; every other port upgrades with STARTTLS when
    /// the server advertises it, mirroring nodemailer's `secure` semantics.
    pub fn new(config: &MailConfig) -> Result<Self, MailSendError> {
        let builder = if config.secure {
            AsyncSmtpTransport::<Tokio1Executor>::relay(&config.host)
                .map_err(|error| MailSendError::new(error.to_string()))?
        } else {
            let tls = TlsParameters::new(config.host.clone())
                .map_err(|error| MailSendError::new(error.to_string()))?;
            AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&config.host)
                .tls(Tls::Opportunistic(tls))
        };

        let mut builder = builder.port(config.port);
        if let (Some(user), Some(password)) = (config.user.clone(), config.password.clone()) {
            builder = builder.credentials(Credentials::new(user, password));
        }

        Ok(Self {
            transport: builder.build(),
            from: config.from.clone(),
        })
    }
}

fn purpose_action(purpose: VerificationPurpose) -> &'static str {
    match purpose {
        VerificationPurpose::Register => "注册",
        VerificationPurpose::EmailChange => "更换邮箱",
        VerificationPurpose::Reset => "找回密码",
    }
}

#[async_trait]
impl MailSender for SmtpMailSender {
    fn configured(&self) -> bool {
        true
    }

    async fn send_verification_code(
        &self,
        message: &VerificationMail,
    ) -> Result<(), MailSendError> {
        let action = purpose_action(message.purpose);
        let subject = format!("{} {action}验证码", message.site_name);
        let text = [
            format!(
                "你的{action}验证码是 {}，{} 分钟内有效。",
                message.code, message.minutes
            ),
            "如非本人操作，请忽略本邮件。".to_string(),
        ]
        .join("\n");

        let email = Message::builder()
            .from(
                self.from
                    .parse()
                    .map_err(|error: lettre::address::AddressError| {
                        MailSendError::new(error.to_string())
                    })?,
            )
            .to(message
                .to
                .parse()
                .map_err(|error: lettre::address::AddressError| {
                    MailSendError::new(error.to_string())
                })?)
            .subject(subject)
            .body(text)
            .map_err(|error| MailSendError::new(error.to_string()))?;

        self.transport
            .send(email)
            .await
            .map_err(|error| MailSendError::new(error.to_string()))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_the_chinese_verification_mail() {
        assert_eq!(purpose_action(VerificationPurpose::Register), "注册");
        assert_eq!(purpose_action(VerificationPurpose::EmailChange), "更换邮箱");
        assert_eq!(purpose_action(VerificationPurpose::Reset), "找回密码");
    }
}
