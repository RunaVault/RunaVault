import React, { useState, useEffect, useRef, useMemo } from "react";
import {
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
  RespondToAuthChallengeCommand,
  ChangePasswordCommand,
  GetUserCommand,
  GlobalSignOutCommand,
  ForgotPasswordCommand,
  ConfirmForgotPasswordCommand,
  AssociateSoftwareTokenCommand,
  VerifySoftwareTokenCommand
} from "@aws-sdk/client-cognito-identity-provider";
import UserInfoTab from "./UserInfoTab";
import SecretsTab from "./SecretsTab";
import CreateSecretForm from "./CreateSecretForm";
import AdminPanel from "./AdminPanel";
import { useTheme } from "./ThemeContext";
import initBackgroundAnimation from "./BackgroundAnimation";
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faUser, faSignOutAlt, faUsersCog, faPlus, faMoon, faSun, faChevronUp, faChevronDown } from '@fortawesome/free-solid-svg-icons';
import "./App.css";
import { copyToClipboard } from "./ClipboardUtils";
import QRCode from 'qrcode';
import { AppProvider, useAppContext } from './AppContext';

// Bootstrap input with its validation message; all other props go to the <input>.
const ValidatedInput = ({ error, ...inputProps }) => (
  <div className="mb-3">
    <input {...inputProps} className={`form-control ${error ? 'is-invalid' : ''}`} />
    {error && <div className="invalid-feedback">{error}</div>}
  </div>
);

// Value, error and onChange for a ValidatedInput; editing a field clears its error.
const bindFieldProps = (validationErrors, setValidationErrors) => (name, value, setValue) => ({
  value,
  error: validationErrors[name],
  onChange: (e) => {
    setValue(e.target.value);
    setValidationErrors(prev => ({...prev, [name]: ""}));
  },
});

const cognitoClient = new CognitoIdentityProviderClient({
  region: import.meta.env.VITE_AWS_REGION,
});

const ChangePasswordForm = ({ accessToken, onSuccess, onCancel }) => {
  const [oldPassword, setOldPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [validationErrors, setValidationErrors] = useState({
    oldPassword: "",
    newPassword: "",
    confirmPassword: ""
  });
  const fieldProps = bindFieldProps(validationErrors, setValidationErrors);

  const validateForm = () => {
    const errors = {};
    if (!oldPassword) errors.oldPassword = "Old password is required";
    if (!newPassword) errors.newPassword = "New password is required";
    if (!confirmPassword) errors.confirmPassword = "Confirm password is required";
    if (newPassword !== confirmPassword) errors.confirmPassword = "Passwords do not match";
    
    setValidationErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setSuccess("");

    if (!validateForm()) return;

    try {
      const command = new ChangePasswordCommand({
        AccessToken: accessToken,
        PreviousPassword: oldPassword,
        ProposedPassword: newPassword,
      });
      await cognitoClient.send(command);
      setSuccess("Password changed successfully");
      setOldPassword("");
      setNewPassword("");
      setConfirmPassword("");
      onSuccess();
    } catch (err) {
      console.error("Change Password Error:", err);
      if (err.name === "NotAuthorizedException") {
        setError("Incorrect old password");
      } else if (err.name === "InvalidParameterException") {
        setError("New password does not meet requirements");
      } else {
        setError(err.message || "Failed to change password");
      }
    }
  };

  return (
    <div className="change-password-form mt-4">
      <h3>Change Password</h3>
      {error && (
        <div className="alert alert-danger" role="alert">
          {error}
        </div>
      )}
      {success && (
        <div className="alert alert-success" role="alert">
          {success}
        </div>
      )}
      <form onSubmit={handleSubmit}>
        <ValidatedInput type="password" placeholder="Old password" {...fieldProps("oldPassword", oldPassword, setOldPassword)} />
        <ValidatedInput type="password" placeholder="New password" {...fieldProps("newPassword", newPassword, setNewPassword)} />
        <ValidatedInput type="password" placeholder="Confirm new password" {...fieldProps("confirmPassword", confirmPassword, setConfirmPassword)} />
        <div className="d-flex justify-content-center gap-3">
          <button type="submit" className="btn btn-primary">
            Save
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
};

// Same rule as /^[^\s@]+@[^\s@]+\.[^\s@]+$/ without regex backtracking:
// exactly one "@", no whitespace, and a dot strictly inside the domain.
const validateEmail = (email) => {
  if (/\s/.test(email)) return false;
  const parts = email.split("@");
  if (parts.length !== 2 || !parts[0]) return false;
  return parts[1].slice(1, -1).includes(".");
};

// Renders "\n"-separated text as separate lines without index-based keys.
const InfoAlert = ({ message, className = "alert alert-info" }) =>
  message ? (
    <div className={`${className} multiline-message`} role="alert">
      {message}
    </div>
  ) : null;

const ForgotPasswordForm = ({ onBackToLogin }) => {
  const [email, setEmail] = useState("");
  const [verificationCode, setVerificationCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [step, setStep] = useState(1);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [validationErrors, setValidationErrors] = useState({
    email: "",
    verificationCode: "",
    newPassword: "",
    confirmPassword: ""
  });
  const fieldProps = bindFieldProps(validationErrors, setValidationErrors);
  const { darkMode } = useTheme();

  const validateForm = () => {
    const errors = {};
    if (step === 1) {
      if (!email) {
        errors.email = "Email is required";
      } else if (!validateEmail(email)) {
        errors.email = "Please enter a valid email";
      }
    } else {
      if (!verificationCode) errors.verificationCode = "Verification code is required";
      if (!newPassword) errors.newPassword = "New password is required";
      if (!confirmPassword) errors.confirmPassword = "Confirm password is required";
      if (newPassword !== confirmPassword) errors.confirmPassword = "Passwords do not match";
    }
    
    setValidationErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const handleRequestCode = async (e) => {
    e.preventDefault();
    setError("");
    setMessage("");

    if (!validateForm()) return;

    try {
      const command = new ForgotPasswordCommand({
        ClientId: import.meta.env.VITE_COGNITO_CLIENT_ID,
        Username: email
      });
      
      await cognitoClient.send(command);
      setStep(2);
      setMessage("Verification code has been sent \nto your email");
    } catch (err) {
      console.error("Error requesting code:", err);
      if (err.name === "UserNotFoundException") {
        setError("User with this email not found");
      } else {
        setError(err.message || "Error sending verification code");
      }
    }
  };

  const handleConfirmPassword = async (e) => {
    e.preventDefault();
    setError("");
    setMessage("");

    if (!validateForm()) return;

    try {
      const command = new ConfirmForgotPasswordCommand({
        ClientId: import.meta.env.VITE_COGNITO_CLIENT_ID,
        Username: email,
        ConfirmationCode: verificationCode,
        Password: newPassword
      });
      
      await cognitoClient.send(command);
      setMessage("Password successfully changed. You can now login with your new password");
      setTimeout(() => {
        onBackToLogin();
      }, 3000);
    } catch (err) {
      console.error("Error confirming password:", err);
      if (err.name === "CodeMismatchException") {
        setError("Invalid verification code");
      } else if (err.name === "InvalidPasswordException") {
        setError("New password doesn't meet security requirements");
      } else {
        setError(err.message || "Error during password recovery");
      }
    }
  };

  return (
    <div className={`login-page-container ${darkMode ? 'dark-mode' : ''}`}>
      <canvas id="canvas" className="background-canvas"></canvas>
      <div className="auth-container p-4 text-center">
        <h1 className="mb-3 logo-header">RunaVault</h1>
        <p className="mb-4">
          {step === 1 ? "Password recovery" : "Enter verification code and new password"}
        </p>
        
        {error && (
          <div className="alert alert-danger" role="alert">
            {error}
          </div>
        )}
        <InfoAlert message={message} />

        {step === 1 ? (
          <form onSubmit={handleRequestCode} className="login-form">
            <ValidatedInput type="text" placeholder="Email" {...fieldProps("email", email, setEmail)} />
            <div className="d-flex justify-content-center gap-3">
              <button type="submit" className="btn btn-primary">
                Send Code
              </button>
            </div>
            <div className="mt-3 text-center">
              <button
                type="button"
                className="btn btn-link text-decoration-none forgot-password"
                onClick={onBackToLogin}
              >
                Back to login
              </button>
            </div>            
          </form>
        ) : (
          <form onSubmit={handleConfirmPassword} className="login-form">
            <ValidatedInput type="text" placeholder="Verification code" {...fieldProps("verificationCode", verificationCode, setVerificationCode)} />
            <ValidatedInput type="password" placeholder="New password" {...fieldProps("newPassword", newPassword, setNewPassword)} />
            <ValidatedInput type="password" placeholder="Confirm password" {...fieldProps("confirmPassword", confirmPassword, setConfirmPassword)} />
            <div className="d-flex justify-content-center gap-3">
              <button type="submit" className="btn btn-primary">
                Change Password
              </button>
            </div>
            <div className="mt-3 text-center">
              <button
                type="button"
                className="btn btn-link text-decoration-none forgot-password"
                onClick={onBackToLogin}
              >
                Back to login
              </button>
            </div>            
          </form>
        )}
      </div>
    </div>
  );
};

const toTokens = (authResult, fallbackRefreshToken) => ({
  id_token: authResult.IdToken,
  access_token: authResult.AccessToken,
  refresh_token: authResult.RefreshToken || fallbackRefreshToken
});

const MFA_CHALLENGES = new Set(["SMS_MFA", "SOFTWARE_TOKEN_MFA"]);

const CHALLENGE_PROMPTS = {
  NEW_PASSWORD_REQUIRED: "Please set a new password",
  SMS_MFA: "Please enter the MFA code sent to your phone",
  SOFTWARE_TOKEN_MFA: "Please enter the MFA code \nfrom your authenticator app",
  MFA_SETUP: ""
};

const LOGIN_SUBTITLES = {
  NEW_PASSWORD_REQUIRED: "",
  SMS_MFA: "Enter MFA code",
  SOFTWARE_TOKEN_MFA: "",
  MFA_SETUP: ""
};

const SIGN_IN_ERRORS = {
  NotAuthorizedException: "Incorrect username or password",
  UserNotFoundException: "User does not exist",
  PasswordResetRequiredException: "Password reset required. Please contact support",
  InvalidParameterException: "Invalid input provided"
};

const submitButtonLabel = (challenge) => {
  if (challenge === "NEW_PASSWORD_REQUIRED") return "Update Password";
  if (MFA_CHALLENGES.has(challenge)) return "Verify Code";
  return "Sign In";
};

const newPasswordErrorMessage = (error) => {
  if (error.name === "InvalidParameterException" && error.message.includes("Cannot modify an already provided email")) {
    return "Email is already confirmed. Please try again without modifying email";
  }
  return error.message || "Failed to complete new password challenge";
};

const validateLoginFields = ({ email, password, challenge, mfaCode, newPassword, confirmNewPassword, verificationCode }) => {
  const errors = {};
  if (!email) {
    errors.email = "Email is required";
  } else if (!validateEmail(email)) {
    errors.email = "Please enter a valid email";
  }
  if (!password && !challenge) errors.password = "Password is required";
  if (challenge === "SMS_MFA" && !mfaCode) errors.mfaCode = "MFA code is required";
  if (challenge === "NEW_PASSWORD_REQUIRED") {
    if (!newPassword) errors.newPassword = "New password is required";
    if (!confirmNewPassword) errors.confirmNewPassword = "Confirm password is required";
    if (newPassword !== confirmNewPassword) errors.confirmNewPassword = "Passwords do not match";
  }
  if (challenge === "MFA_SETUP" && verificationCode && !/^\d{6}$/.test(verificationCode)) {
    errors.verificationCode = "Please enter a valid 6-digit code";
  }
  return errors;
};

const MfaSetupStep = ({ canvasRef, secretCode, copyMessage, onCopySecretCode, verificationCode, verificationError, onVerificationCodeChange }) => (
  <div className="mb-4 text-center">
    <h4 className="mb-3">Multi-factor <br />authentication setup</h4>
    <div className="alert alert-info mb-3" role="alert">
      <p className="mb-1"><strong>Step 1:</strong> Install an authenticator app<br /> on your phone:</p>
      <ul className="text-start mb-0">
        <li>Google Authenticator</li>
        <li>Microsoft Authenticator</li>
        <li>Authy</li>
      </ul>
    </div>

    <div className="alert alert-info mb-3" role="alert">
      <p className="mb-1"><strong>Step 2:</strong> Scan the QR code in the app:</p>
    </div>

    <div className="card mb-4">
      <div className="card-body">
        <div className="d-flex justify-content-center mb-3">
          <canvas ref={canvasRef} className="qr-code-canvas"></canvas>
        </div>
        {secretCode && (
          <div className="mb-3">
            <p className="fw-bold mb-2">Or enter this code manually:</p>
            <button
              type="button"
              className="secret-code"
              onClick={onCopySecretCode}
              title="Click to copy"
            >
              {secretCode}
            </button>
            {copyMessage && (
              <div className="copy-message text-success">
                {copyMessage}
              </div>
            )}
            <small className="text-muted">Click on the code to copy it to clipboard</small>
          </div>
        )}
      </div>
    </div>

    <div className="alert alert-info mb-3" role="alert">
      <p className="mb-1"><strong>Step 3:</strong> Enter the 6-digit code generated <br />by the app:</p>
    </div>

    <div className="mb-3">
      <input
        type="text"
        className={`input-code form-control form-control-lg text-center ${verificationError ? 'is-invalid' : ''}`}
        placeholder="Enter 6-digit code from app"
        aria-label="6-digit code from authenticator app"
        value={verificationCode}
        onChange={(e) => onVerificationCodeChange(e.target.value.replaceAll(/\D/g, '').substring(0, 6))}
      />
      {verificationError && (
        <div className="invalid-feedback">{verificationError}</div>
      )}
    </div>
    <button type="submit" className="btn btn-lg btn-primary w-100">
      Verify
    </button>
  </div>
);

const LoginForm = ({ onSignIn }) => {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [mfaCode, setMfaCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [challenge, setChallenge] = useState(null);
  const [session, setSession] = useState(null);
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [validationErrors, setValidationErrors] = useState({
    email: "",
    password: "",
    mfaCode: "",
    newPassword: "",
    confirmNewPassword: "",
    verificationCode: ""
  });
  const fieldProps = bindFieldProps(validationErrors, setValidationErrors);
  const { darkMode } = useTheme();

  const [secretCode, setSecretCode] = useState("");
  const [verificationCode, setVerificationCode] = useState("");
  const canvasRef = useRef(null);

  const [copyMessage, setCopyMessage] = useState("");

  const [confirmNewPassword, setConfirmNewPassword] = useState("");

  const goToNextChallenge = (response, nextMessage) => {
    setChallenge(response.ChallengeName);
    setSession(response.Session);
    setMessage(nextMessage);
  };

  const setupMFA = async () => {
    try {
      const response = await cognitoClient.send(new AssociateSoftwareTokenCommand({ Session: session }));

      if (response.SecretCode) {
        setSecretCode(response.SecretCode);
        const otpauth = `otpauth://totp/RunaVault:${email}?secret=${response.SecretCode}&issuer=RunaVault`;
        if (canvasRef.current) {
          await QRCode.toCanvas(canvasRef.current, otpauth, { width: 200 });
        }
      }

      if (response.Session) {
        setSession(response.Session);
      }
    } catch (error) {
      console.error("Error setting up MFA:", error);
      setError(error.message || "Failed to set up MFA");
    }
  };

  const resetAfterMfaSetup = () => {
    setChallenge(null);
    setMessage("MFA setup successful! Please sign in again");
    setTimeout(() => {
      setEmail("");
      setPassword("");
      setVerificationCode("");
      setSession(null);
      setSecretCode("");
      setMessage("");
    }, 3000);
  };

  const completeMfaSetup = async (mfaSession) => {
    try {
      const challengeResponse = await cognitoClient.send(new RespondToAuthChallengeCommand({
        ClientId: import.meta.env.VITE_COGNITO_CLIENT_ID,
        ChallengeName: "MFA_SETUP",
        Session: mfaSession,
        ChallengeResponses: {
          USERNAME: email,
          ANSWER: verificationCode
        }
      }));

      if (challengeResponse.AuthenticationResult) {
        await onSignIn(toTokens(challengeResponse.AuthenticationResult), setError);
        setVerificationCode("");
        setSecretCode("");
        setChallenge(null);
      } else if (challengeResponse.ChallengeName) {
        goToNextChallenge(challengeResponse, `MFA setup successful. Next challenge: ${challengeResponse.ChallengeName}`);
      } else {
        resetAfterMfaSetup();
      }
    } catch (error) {
      console.error("Error completing MFA setup:", error);
      setError(error.message || "Failed to complete MFA setup");
    }
  };

  const verifyMfaToken = async () => {
    try {
      const response = await cognitoClient.send(new VerifySoftwareTokenCommand({
        Session: session,
        UserCode: verificationCode
      }));

      if (response.Status === 'SUCCESS') {
        await completeMfaSetup(response.Session);
      } else {
        setError("Failed to verify MFA code. Please try again");
      }
    } catch (error) {
      console.error("Error verifying MFA code:", error);
      setError(error.message || "Failed to verify MFA code");
    }
  };

  useEffect(() => {
    if (challenge === "MFA_SETUP" && !secretCode && session) {
      void setupMFA();
    }
  }, [challenge, secretCode, session]);

  const copySecretCode = async () => {
    if (!secretCode) return;
    try {
      await copyToClipboard(secretCode);
      setCopyMessage("Code copied to clipboard!");
      setTimeout(() => setCopyMessage(""), 3000);
    } catch (err) {
      console.error("Failed to copy code: ", err);
      setError("Failed to copy code to clipboard");
    }
  };

  if (showForgotPassword) {
    return <ForgotPasswordForm onBackToLogin={() => setShowForgotPassword(false)} />;
  }

  const validateForm = () => {
    const errors = validateLoginFields({
      email, password, challenge, mfaCode, newPassword, confirmNewPassword, verificationCode
    });
    setValidationErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const respondToNewPasswordChallenge = async () => {
    if (newPassword !== confirmNewPassword) {
      setError("New passwords do not match");
      return;
    }

    try {
      const challengeResponse = await cognitoClient.send(new RespondToAuthChallengeCommand({
        ClientId: import.meta.env.VITE_COGNITO_CLIENT_ID,
        ChallengeName: "NEW_PASSWORD_REQUIRED",
        Session: session,
        ChallengeResponses: {
          USERNAME: email,
          NEW_PASSWORD: newPassword
        }
      }));

      if (challengeResponse.ChallengeName) {
        const nextMessage = challengeResponse.ChallengeName === "MFA_SETUP"
          ? "Please set up MFA authentication"
          : `Next challenge: ${challengeResponse.ChallengeName}`;
        goToNextChallenge(challengeResponse, nextMessage);
      } else if (challengeResponse.AuthenticationResult) {
        await onSignIn(toTokens(challengeResponse.AuthenticationResult), setError);
        setChallenge(null);
        setNewPassword("");
        setConfirmNewPassword("");
      } else {
        setError("Failed to complete new password challenge");
      }
    } catch (error) {
      console.error("New password challenge error:", error.name);
      setError(newPasswordErrorMessage(error));
    }
  };

  const respondToMfaChallenge = async () => {
    const codeField = challenge === "SMS_MFA" ? "SMS_MFA_CODE" : "SOFTWARE_TOKEN_MFA_CODE";
    const challengeResponse = await cognitoClient.send(new RespondToAuthChallengeCommand({
      ClientId: import.meta.env.VITE_COGNITO_CLIENT_ID,
      ChallengeName: challenge,
      ChallengeResponses: {
        USERNAME: email,
        [codeField]: mfaCode,
      },
      Session: session,
    }));

    if (challengeResponse.AuthenticationResult) {
      await onSignIn(toTokens(challengeResponse.AuthenticationResult), setError);
      setChallenge(null);
      setMfaCode("");
    } else if (challengeResponse.ChallengeName) {
      goToNextChallenge(challengeResponse, `Next challenge: ${challengeResponse.ChallengeName}`);
    } else {
      setError("Invalid MFA code");
    }
  };

  const signInWithPassword = async () => {
    const response = await cognitoClient.send(new InitiateAuthCommand({
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: import.meta.env.VITE_COGNITO_CLIENT_ID,
      AuthParameters: {
        USERNAME: email,
        PASSWORD: password,
      },
    }));

    if (response.ChallengeName) {
      goToNextChallenge(
        response,
        CHALLENGE_PROMPTS[response.ChallengeName] ?? `Unsupported challenge: ${response.ChallengeName}`
      );
    } else if (response.AuthenticationResult) {
      await onSignIn(toTokens(response.AuthenticationResult), setError);
    } else {
      setError("Unexpected response from Cognito");
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setMessage("");

    if (!validateForm()) return;

    try {
      if (challenge === "MFA_SETUP" && verificationCode) {
        await verifyMfaToken();
      } else if (challenge === "NEW_PASSWORD_REQUIRED") {
        await respondToNewPasswordChallenge();
      } else if (MFA_CHALLENGES.has(challenge)) {
        await respondToMfaChallenge();
      } else {
        await signInWithPassword();
      }
    } catch (err) {
      console.error("Authentication Error:", err.name);
      setError(SIGN_IN_ERRORS[err.name] ?? (err.message || "Failed to sign in"));
    }
  };

  const showCredentials = !challenge || challenge === "NEW_PASSWORD_REQUIRED";

  return (
    <div className={`login-page-container ${darkMode ? 'dark-mode' : ''}`}>
      <canvas id="canvas" className="background-canvas"></canvas>
      <div className="auth-container p-4 text-center">
        <h1 className="mb-3 logo-header">RunaVault</h1>
        <p className="mb-4">
          {LOGIN_SUBTITLES[challenge] ?? "Please sign in to continue"}
        </p>
        <form onSubmit={handleSubmit} className="login-form">
          {error && (
            <div className="alert alert-danger" role="alert">
              {error}
            </div>
          )}
          <InfoAlert message={message} />

          {/* Display different forms depending on the challenge */}
          {challenge === "MFA_SETUP" ? (
            <MfaSetupStep
              canvasRef={canvasRef}
              secretCode={secretCode}
              copyMessage={copyMessage}
              onCopySecretCode={() => void copySecretCode()}
              verificationCode={verificationCode}
              verificationError={validationErrors.verificationCode}
              onVerificationCodeChange={(value) => {
                setVerificationCode(value);
                setValidationErrors(prev => ({ ...prev, verificationCode: "" }));
              }}
            />
          ) : (
            <>
              {showCredentials && (
                <ValidatedInput type="text" placeholder="Email" disabled={challenge === "NEW_PASSWORD_REQUIRED"} {...fieldProps("email", email, setEmail)} />
              )}
              {showCredentials && (
                <ValidatedInput type="password" placeholder={challenge === "NEW_PASSWORD_REQUIRED" ? "Current password" : "Password"} disabled={challenge === "NEW_PASSWORD_REQUIRED"} {...fieldProps("password", password, setPassword)} />
              )}
              {challenge === "NEW_PASSWORD_REQUIRED" && (
                <>
                  <ValidatedInput type="password" placeholder="New password" {...fieldProps("newPassword", newPassword, setNewPassword)} />
                  <ValidatedInput type="password" placeholder="Confirm new password" {...fieldProps("confirmNewPassword", confirmNewPassword, setConfirmNewPassword)} />
                </>
              )}
              {MFA_CHALLENGES.has(challenge) && (
                <ValidatedInput type="text" placeholder={challenge === "SMS_MFA" ? "SMS MFA code" : "Authenticator code"} {...fieldProps("mfaCode", mfaCode, setMfaCode)} />
              )}
              <div className="d-flex justify-content-center gap-3">
                <button type="submit" className="btn btn-primary">
                  {submitButtonLabel(challenge)}
                </button>
              </div>
              {!challenge && (
                <div className="mt-3 text-center">
                  <button
                    type="button"
                    className="btn btn-link text-decoration-none forgot-password"
                    onClick={() => setShowForgotPassword(true)}
                  >
                    Forgot password?
                  </button>
                </div>
              )}
            </>
          )}
        </form>
      </div>
    </div>
  );
};

const nowInSeconds = () => Math.floor(Date.now() / 1000);

// Refresh five minutes before the access token actually expires.
const isTokenExpiring = ({ tokenTimestamp, expiresIn }) =>
  nowInSeconds() - Number.parseInt(tokenTimestamp, 10) >= Number.parseInt(expiresIn, 10) - 300;

// Session saved by older versions under camelCase keys.
const LEGACY_SESSION_KEYS = { id: "idToken", access: "accessToken", refresh: "refreshToken" };
const SESSION_KEYS = { id: "id_token", access: "access_token", refresh: "refresh_token" };

const readStoredSession = (keys) => {
  const stored = {
    tokens: {
      id_token: localStorage.getItem(keys.id),
      access_token: localStorage.getItem(keys.access),
      refresh_token: localStorage.getItem(keys.refresh)
    },
    tokenTimestamp: localStorage.getItem("tokenTimestamp"),
    expiresIn: localStorage.getItem("expiresIn")
  };
  const complete = Object.values(stored.tokens).every(Boolean) && stored.tokenTimestamp && stored.expiresIn;
  return complete ? stored : null;
};

const fetchUserInfo = async (accessToken) => {
  const userData = await cognitoClient.send(new GetUserCommand({ AccessToken: accessToken }));
  return {
    username: userData.Username,
    attributes: Object.fromEntries(userData.UserAttributes.map(attr => [attr.Name, attr.Value]))
  };
};

const refreshLegacySession = async (storedRefreshToken) => {
  const response = await cognitoClient.send(new InitiateAuthCommand({
    AuthFlow: "REFRESH_TOKEN_AUTH",
    ClientId: import.meta.env.VITE_COGNITO_CLIENT_ID,
    AuthParameters: {
      REFRESH_TOKEN: storedRefreshToken
    }
  }));
  if (!response.AuthenticationResult) {
    throw new Error('Failed to refresh token');
  }

  const newTokens = toTokens(response.AuthenticationResult, storedRefreshToken);
  localStorage.setItem('accessToken', newTokens.access_token);
  localStorage.setItem('idToken', newTokens.id_token);
  if (newTokens.refresh_token) {
    localStorage.setItem('refreshToken', newTokens.refresh_token);
  }
  localStorage.setItem('expiresIn', response.AuthenticationResult.ExpiresIn.toString());
  localStorage.setItem('tokenTimestamp', nowInSeconds().toString());
  return newTokens;
};

const isAccessTokenExpiredError = (error) =>
  error.name === "NotAuthorizedException" && error.message.includes("Access Token has expired");

const AppHeader = ({ darkMode, onToggleDarkMode, email, isAdmin, onShowUserInfo, onToggleAdminPanel, onSignOut }) => (
  <header className="header">
    <div className="left-side-header">
      <h1 className="app-header-title">RunaVault</h1>
    </div>
    <div className="right-side-header">
      <button
        className="btn theme-toggle-button"
        onClick={onToggleDarkMode}
        title={darkMode ? "Switch to light theme" : "Switch to dark theme"}
      >
        <FontAwesomeIcon icon={darkMode ? faSun : faMoon} />
      </button>
      <button className="btn user-info" onClick={onShowUserInfo}>
        <FontAwesomeIcon icon={faUser} className="me-2" />
        {email || "User"}
      </button>
      {isAdmin && (
        <button className="btn admin-button" onClick={onToggleAdminPanel}>
          <FontAwesomeIcon icon={faUsersCog} className="me-2" />
          Admin Panel
        </button>
      )}
      <button className="btn logout" onClick={onSignOut}>
        <FontAwesomeIcon icon={faSignOutAlt} className="me-2" />
        Sign Out
      </button>
    </div>
  </header>
);

const tabClass = (isActive) => `btn tab-button ${isActive ? "active" : ""} me-2`;

const GroupTabs = ({ activeTab, selectedGroup, isCreatingSecret, hasSharedWithMeSecrets, userGroups, isExpanded, onToggleExpanded, onAddSecret, onSelectTab }) => (
  <div className={`group-tabs mb-3 ${isExpanded ? 'expanded' : ''}`}>
    {!isCreatingSecret && (
      <button
        className="btn add-secret-btn me-2"
        onClick={(e) => {
          e.stopPropagation();
          onAddSecret();
        }}
        title="Add a New Password"
      >
        <FontAwesomeIcon icon={faPlus} />
      </button>
    )}
    <button
      className={tabClass(activeTab === "secrets" && !selectedGroup)}
      onClick={() => onSelectTab("secrets", null)}
    >
      My Secrets
    </button>
    {hasSharedWithMeSecrets && (
      <button
        className={tabClass(activeTab === "shared-with-me")}
        onClick={() => onSelectTab("shared-with-me", null)}
      >
        Shared with Me
      </button>
    )}
    {userGroups.map(group => (
      <button
        key={group}
        className={tabClass(activeTab === "secrets" && selectedGroup === group)}
        title={`Group: ${group}`}
        onClick={() => onSelectTab("secrets", group)}
      >
        {group}
      </button>
    ))}
    {userGroups.length > 5 && (
      <button
        className="expand-button"
        onClick={onToggleExpanded}
        title={isExpanded ? "Collapse groups" : "Expand groups"}
      >
        <FontAwesomeIcon icon={isExpanded ? faChevronUp : faChevronDown} />
      </button>
    )}
  </div>
);

const UserInfoPanel = ({ userInfo, userTokens, showChangePassword, onShowChangePassword, onRefreshSession, onPasswordChanged }) => {
  if (showChangePassword) {
    return (
      <ChangePasswordForm
        accessToken={userTokens?.access_token}
        idToken={userTokens?.id_token}
        onSuccess={onPasswordChanged}
        onCancel={() => onShowChangePassword(false)}
      />
    );
  }
  return (
    <div>
      <UserInfoTab
        user={{...userInfo, id_token: userTokens?.id_token, access_token: userTokens?.access_token, refresh_token: userTokens?.refresh_token}}
        onRefreshSession={onRefreshSession}
      />
      <button
        className="btn btn-primary mt-3"
        onClick={() => onShowChangePassword(true)}
      >
        Change Password
      </button>
    </div>
  );
};

const SecretsPanel = ({ userTokens, isCreatingSecret, existingTags, onSecretCreated, onOpenForm, selectedGroup, sharedWithMe, secrets, onUpdateSecretsData }) => {
  if (isCreatingSecret) {
    return (
      <CreateSecretForm
        accessToken={userTokens?.access_token}
        idToken={userTokens?.id_token}
        existingTags={existingTags}
        onSecretCreated={onSecretCreated}
        onOpenForm={onOpenForm}
      />
    );
  }
  return (
    <SecretsTab
      accessToken={userTokens?.access_token}
      idToken={userTokens?.id_token}
      group={selectedGroup}
      mode={sharedWithMe ? "sharedWithMe" : undefined}
      secretsData={secrets}
      onUpdateSecretsData={onUpdateSecretsData}
    />
  );
};

function App() {
  const { darkMode, toggleDarkMode } = useTheme();
  const [activeTab, setActiveTab] = useState("secrets");
  const [isCreatingSecret, setIsCreatingSecret] = useState(false);
  const [selectedGroup, setSelectedGroup] = useState(null);
  const [showAdminPanel, setShowAdminPanel] = useState(false);
  const [hasSharedWithMeSecrets, setHasSharedWithMeSecrets] = useState(false);
  const [userGroups, setUserGroups] = useState([]);
  const [lastGroupRefresh, setLastGroupRefresh] = useState(0);
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [userTokens, setUserTokens] = useState(null);
  const [userInfo, setUserInfo] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [authError, setAuthError] = useState(null);
  const { secrets, updateSecrets, resetState } = useAppContext();
  const [isGroupsExpanded, setIsGroupsExpanded] = useState(false);

  useEffect(() => {
    const checkAuth = async () => {
      const stored = readStoredSession(LEGACY_SESSION_KEYS);
      if (stored) {
        try {
          const tokens = isTokenExpiring(stored)
            ? await refreshLegacySession(stored.tokens.refresh_token)
            : stored.tokens;
          setUserTokens(tokens);
          setUserInfo(await fetchUserInfo(tokens.access_token));
          setIsAuthenticated(true);
        } catch (error) {
          console.error('Session restore failed:', error.name);
          cleanAndSignOut();
        }
      }
      setIsLoading(false);
    };

    void checkAuth();
  }, []);

  useEffect(() => {
    if (!isAuthenticated) {
      setTimeout(() => {
        initBackgroundAnimation();
      }, 100);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    const checkSession = async () => {
      const stored = readStoredSession(SESSION_KEYS);
      if (!stored) return;

      const refreshAndReload = async () => {
        setUserTokens(stored.tokens);
        const refreshed = await refreshTokenAndUserInfo();
        if (!refreshed) {
          throw new Error("Failed to refresh token");
        }
        window.location.reload();
      };

      const restoreSession = async () => {
        try {
          setUserInfo(await fetchUserInfo(stored.tokens.access_token));
          setUserTokens(stored.tokens);
          setIsAuthenticated(true);
        } catch (error) {
          if (!isAccessTokenExpiredError(error)) throw error;
          await refreshAndReload();
        }
      };

      setIsLoading(true);
      try {
        if (isTokenExpiring(stored)) {
          await refreshAndReload();
        } else {
          await restoreSession();
        }
      } catch (error) {
        console.error("Session validation failed, attempting to refresh tokens:", error.name);
        setUserTokens(stored.tokens);
        const refreshed = await refreshTokenAndUserInfo();
        if (!refreshed) {
          cleanAndSignOut();
        }
        setIsAuthenticated(true);
        window.location.reload();
      } finally {
        setIsLoading(false);
      }
    };

    void checkSession();
  }, []);

  const handleSignIn = async (tokens, setError) => {
    try {
      localStorage.setItem("id_token", tokens.id_token);
      localStorage.setItem("access_token", tokens.access_token);
      if (tokens.refresh_token) {
        localStorage.setItem("refresh_token", tokens.refresh_token);
      }
      localStorage.setItem("tokenTimestamp", nowInSeconds().toString());
      localStorage.setItem("expiresIn", "3600");
      
      setUserInfo(await fetchUserInfo(tokens.access_token));
      setUserTokens(tokens);
      setIsAuthenticated(true);
    } catch (error) {
      console.error("Error processing sign-in:", error);
      if (setError) {
        setError("Failed to process authentication. Please try again");
      } else {
        setAuthError(error);
      }
    }
  };

  const signOut = async () => {
    try {
      if (userTokens?.access_token) {
        const command = new GlobalSignOutCommand({
          AccessToken: userTokens.access_token
        });
        await cognitoClient.send(command);
      }
    } catch (error) {
      console.error("Error during sign out:", error);
    } finally {
      cleanAndSignOut();
    }
  };

  const cleanAndSignOut = () => {
    localStorage.clear();
    sessionStorage.clear();

    document.cookie.split(";").forEach(function(c) {
      document.cookie = c.replace(/^ +/, "").replace(/=.*/, 
        "=;expires=" + new Date().toUTCString() + ";path=/");
    });

    setIsAuthenticated(false);
    setUserTokens(null);
    setUserInfo(null);
    setAuthError(null);
    setShowAdminPanel(false);
    setShowChangePassword(false);
    resetState();
  };

  const getUserGroups = () => {
    if (!userTokens?.id_token) return [];
    try {
      const payload = JSON.parse(atob(userTokens.id_token.split('.')[1]));
      return payload['cognito:groups'] || [];
    } catch (error) {
      console.error('Error decoding ID token:', error);
      return [];
    }
  };

  useEffect(() => {
    if (userTokens?.id_token) {
      const groups = getUserGroups();
      setUserGroups(groups);
    }
  }, [userTokens?.id_token]);

  useEffect(() => {
    if (userGroups.length > 0) {
      resetSecretsData();
    }
  }, [userGroups]);

  const fetchSharedWithMeCount = async () => {
    if (!isAuthenticated || !userTokens?.access_token) return;
    
    try {
      const userId = userInfo?.username || JSON.parse(atob(userTokens.id_token.split('.')[1])).sub;
      
      const sharedWithMeSecrets = secrets?.secrets?.filter(secret => 
        secret.shared_with?.users?.includes(userId) && !secret.owned_by_me
      ) || [];
      
      setHasSharedWithMeSecrets(sharedWithMeSecrets.length > 0);
    } catch (error) {
      console.error("Error fetching shared secrets count:", error);
      setHasSharedWithMeSecrets(false);
    }
  };

  const updateSecretsData = (data) => {
    updateSecrets(data);
    const userId = userInfo?.username || JSON.parse(atob(userTokens.id_token.split('.')[1])).sub;
    const sharedWithMeSecrets = data.secrets.filter(secret => 
      secret.shared_with?.users?.includes(userId) && !secret.owned_by_me
    );
    setHasSharedWithMeSecrets(sharedWithMeSecrets.length > 0);
  };

  useEffect(() => {
    if (isAuthenticated && secrets) {
      void fetchSharedWithMeCount();
    }
  }, [isAuthenticated, secrets]);

  const isAdmin = userGroups.includes("Admin");

  const existingTags = useMemo(() => {
    if (!secrets?.secrets) return [];
    const tagSet = new Set();
    secrets.secrets.forEach(secret => {
      (secret.tags || []).forEach(tag => {
        if (tag && tag !== "NONE") tagSet.add(tag);
      });
    });
    return Array.from(tagSet).sort((a, b) => Number(a > b) - Number(a < b)).map(tag => ({ value: tag, label: tag }));
  }, [secrets]);

  const resetSecretsData = () => {
    resetState();
  };

  const refreshTokenAndUserInfo = async () => {
    if (!localStorage.getItem("refresh_token")) {
      console.error("No refresh token available");
      return false;
    }
    
    try {
      const command = new InitiateAuthCommand({
        AuthFlow: "REFRESH_TOKEN_AUTH",
        ClientId: import.meta.env.VITE_COGNITO_CLIENT_ID,
        AuthParameters: {
          REFRESH_TOKEN: localStorage.getItem("refresh_token")
        }
      });
      
      const response = await cognitoClient.send(command);
      
      if (response.AuthenticationResult) {
        const newTokens = {
          id_token: response.AuthenticationResult.IdToken,
          access_token: response.AuthenticationResult.AccessToken,
        };
        
        localStorage.setItem("id_token", newTokens.id_token);
        localStorage.setItem("access_token", newTokens.access_token);
        localStorage.setItem("tokenTimestamp", Math.floor(Date.now() / 1000).toString());
        localStorage.setItem("expiresIn", response.AuthenticationResult.ExpiresIn.toString());
        
        setUserTokens(newTokens);
        
        setUserInfo(await fetchUserInfo(newTokens.access_token));

        const groups = getUserGroups();
        setUserGroups(groups);
        
        resetSecretsData();
        
        return true;
      }
      
      return false;
    } catch (error) {
      console.error("Error refreshing tokens:", error);
      cleanAndSignOut();
      return false;
    }
  };

  useEffect(() => {
    if (isAuthenticated) {
      const refreshInterval = setInterval(async () => {
        await refreshTokenAndUserInfo();
      }, 30 * 60 * 1000);

      return () => clearInterval(refreshInterval);
    }
  }, [isAuthenticated]);

  const refreshSessionAndData = async () => {
    try {
      const success = await refreshTokenAndUserInfo();
      if (success) {
        const groups = getUserGroups();
        setUserGroups(groups);
        resetSecretsData();
        setLastGroupRefresh(Date.now());
      }
      return success;
    } catch (err) {
      console.error("Session refresh failed:", err);
      return false;
    }
  };

  useEffect(() => {
    if (userTokens?.id_token) {
      const groups = getUserGroups();
      setUserGroups(groups);
    }
  }, [userTokens?.id_token, lastGroupRefresh]);

  useEffect(() => {
    if (userGroups.length > 0) {
      resetSecretsData();
    }
  }, [userGroups, lastGroupRefresh]);




  if (isLoading) {
    return (
      <div className="container py-3">
        <div className="text-center text-muted fs-5">Loading...</div>
      </div>
    );
  }

  if (authError) {
    return (
      <div className="container py-3">
        <div className="alert alert-danger text-center" role="alert">
          <h2>Authentication Error</h2>
          <p>{authError.message}</p>
          <button
            className="btn btn-danger"
            onClick={cleanAndSignOut}
          >
            Sign Out
          </button>
        </div>
      </div>
    );
  }

  if (isAuthenticated) {
    return (
      <div className={`app-wrapper ${darkMode ? 'dark-mode' : ''}`}>
        <AppHeader
          darkMode={darkMode}
          onToggleDarkMode={toggleDarkMode}
          email={userInfo?.attributes?.email}
          isAdmin={isAdmin}
          onShowUserInfo={() => {
            setActiveTab("user-info");
            setShowAdminPanel(false);
            setShowChangePassword(false);
            setIsCreatingSecret(false);
          }}
          onToggleAdminPanel={() => setShowAdminPanel(prev => !prev)}
          onSignOut={signOut}
        />

        <div className="container py-3">
          <div className="auth-container p-4">
            {showAdminPanel && isAdmin ? (
              <AdminPanel
                accessToken={userTokens?.access_token}
                onClose={() => setShowAdminPanel(false)}
              />
            ) : (
              <>
                <GroupTabs
                  activeTab={activeTab}
                  selectedGroup={selectedGroup}
                  isCreatingSecret={isCreatingSecret}
                  hasSharedWithMeSecrets={hasSharedWithMeSecrets}
                  userGroups={userGroups}
                  isExpanded={isGroupsExpanded}
                  onToggleExpanded={() => setIsGroupsExpanded(prev => !prev)}
                  onAddSecret={() => {
                    setSelectedGroup(null);
                    setIsCreatingSecret(true);
                    setActiveTab("secrets");
                  }}
                  onSelectTab={(tab, group) => {
                    setActiveTab(tab);
                    setSelectedGroup(group);
                    setIsCreatingSecret(false);
                    setShowChangePassword(false);
                  }}
                />
                <div className="tab-content">
                  {activeTab === "user-info" && (
                    <UserInfoPanel
                      userInfo={userInfo}
                      userTokens={userTokens}
                      showChangePassword={showChangePassword}
                      onShowChangePassword={setShowChangePassword}
                      onRefreshSession={refreshSessionAndData}
                      // A password change ends every session (GlobalSignOut revokes all
                      // refresh tokens), so a stolen token stops working too.
                      onPasswordChanged={signOut}
                    />
                  )}
                  {(activeTab === "secrets" || activeTab === "shared-with-me") && (
                    <SecretsPanel
                      userTokens={userTokens}
                      isCreatingSecret={isCreatingSecret}
                      existingTags={existingTags}
                      onSecretCreated={() => {
                        setIsCreatingSecret(false);
                        resetSecretsData();
                      }}
                      onOpenForm={() => setIsCreatingSecret(true)}
                      selectedGroup={selectedGroup}
                      sharedWithMe={activeTab === "shared-with-me"}
                      secrets={secrets}
                      onUpdateSecretsData={updateSecretsData}
                    />
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  return <LoginForm onSignIn={handleSignIn} />;
}

export default function AppWrapper() {
  return (
    <AppProvider>
      <App />
    </AppProvider>
  );
}