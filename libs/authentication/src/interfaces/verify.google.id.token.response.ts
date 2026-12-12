export interface VerifyGoogleIdTokenResponse {
  iss: string;
  azp?: string;
  aud: string;
  sub: string;
  email: string;
  email_verified: string | boolean;
  name?: string;
  picture?: string;
  given_name?: string;
  family_name?: string;
  locale?: string;
  iat: string;
  exp: string;
  alg?: string;
  kid?: string;
}
