export enum SocialAuthProvider {
  google = 'google',
}

export interface SocialAuthParams {
  idToken: string;
  socialAuthProvider: SocialAuthProvider;
}
