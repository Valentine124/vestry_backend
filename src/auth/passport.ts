import passport from "passport";
import { Strategy as FacebookStrategy } from "passport-facebook";
import { Strategy as GoogleStrategy } from "passport-google-oauth20";
import { env } from "../config/env.js";

export interface OAuthProfile {
  provider: "GOOGLE" | "FACEBOOK";
  providerAccountId: string;
  email: string;
  name: string;
  emailVerified: boolean;
}

passport.use(
  "google",
  new GoogleStrategy(
    {
      clientID: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      callbackURL: env.GOOGLE_CALLBACK_URL,
      scope: ["email", "profile"],
      state: true,
    },
    (_accessToken, _refreshToken, profile, done) => {
      const email = profile.emails?.find((item) => item.verified)?.value?.trim().toLowerCase();
      const verified = profile._json.email_verified === true;
      if (!email || !verified) {
        done(null, false, { message: "A verified Google email is required" });
        return;
      }

      done(null, {
        provider: "GOOGLE",
        providerAccountId: profile.id,
        email,
        name: profile.displayName || email.split("@")[0] || email,
        emailVerified: true,
      } satisfies OAuthProfile);
    },
  ),
);

passport.use(
  "facebook",
  new FacebookStrategy(
    {
      clientID: env.FACEBOOK_APP_ID,
      clientSecret: env.FACEBOOK_APP_SECRET,
      callbackURL: env.FACEBOOK_CALLBACK_URL,
      profileFields: ["id", "displayName", "emails"],
      scope: ["email"],
      state: true,
    },
    (_accessToken, _refreshToken, profile, done) => {
      const email = profile.emails?.[0]?.value?.trim().toLowerCase();
      if (!email) {
        done(null, false, { message: "A Facebook email address is required" });
        return;
      }

      done(null, {
        provider: "FACEBOOK",
        providerAccountId: profile.id,
        email,
        name: profile.displayName || email.split("@")[0] || email,
        // Facebook does not return an email verification flag in this strategy.
        emailVerified: false,
      } satisfies OAuthProfile);
    },
  ),
);

export { passport };

