// SPDX-License-Identifier: GPL-3.0-or-later
// Which Firebase project the account talks to, and whether sign-in is
// turned on at all. There are two projects: the real one, which a packaged
// app uses, and a staging one for everything else, so a development run
// never touches real accounts. `OFFLANE_CLOUD=prod|staging` picks one by
// name for a run.
//
// Sign-in is on unless `OFFLANE_ACCOUNTS=0` turns it off for one run. The
// switch is kept for a run that must make no account request at all, such
// as the tests and the recordings: with it off the account makes no request,
// keeps no file and starts no timer, and every face is told it is
// unavailable.
//
// Pure: the build and the environment are passed in.

/** The two projects, by name. */
export type CloudName = 'prod' | 'staging';

/** One project, as the account needs it. */
export type CloudProject = {
  name: CloudName;
  /** Where the website is: the sign-in and account pages, and under `/api`
   *  the calls the core makes, which the website passes on to the
   *  project's functions. */
  hostingBase: string;
  /** The project's web API key. */
  apiKey: string;
  projectId: string;
};

/** A project, and whether sign-in is on in this run. */
export type CloudConfig = CloudProject & { accounts: 'off' | 'on' };

export const CLOUD_PROJECTS: Readonly<Record<CloudName, CloudProject>> = {
  prod: {
    name: 'prod',
    hostingBase: 'https://www.offlane.app',
    // A Firebase web API key is public by design: it names the project to
    // Google's services and grants nothing on its own, and the same key is
    // served to every visitor of the website. It is not a secret.
    apiKey: 'AIzaSyB-RPonThs_Sw0Y1WVdJAXK7gAgPdWPWYo', // gitleaks:allow
    projectId: 'offlane-73431',
  },
  staging: {
    name: 'staging',
    hostingBase: 'https://staging.offlane.app',
    // Public by design, as the key above is: not a secret.
    apiKey: 'AIzaSyAsv3LzdI4jJwCwuAqWiSM4betBQpugrN0', // gitleaks:allow
    projectId: 'offlane-staging',
  },
};

/** The environment's switches that are read here. */
export type CloudEnv = {
  OFFLANE_CLOUD?: string;
  OFFLANE_ACCOUNTS?: string;
};

/** The project a run uses: the one `OFFLANE_CLOUD` names, or else the real
 *  one for a packaged app and staging for any other. A name that is neither
 *  is not a choice, so the build decides. */
export function cloudName(packaged: boolean, env: CloudEnv): CloudName {
  const asked = env.OFFLANE_CLOUD;
  if (asked === 'prod' || asked === 'staging') return asked;
  return packaged ? 'prod' : 'staging';
}

/** Whether sign-in is on in this run: always, unless turned off by exactly
 *  `0`, which a run that must make no account request (the tests, the
 *  recordings) asks for. Any other value leaves it on, so a mistyped switch
 *  never takes sign-in away from the person. */
export function accountsSwitch(env: CloudEnv): 'off' | 'on' {
  return env.OFFLANE_ACCOUNTS === '0' ? 'off' : 'on';
}

/** The whole of it for one run. */
export function cloudConfig(packaged: boolean, env: CloudEnv): CloudConfig {
  return {
    ...CLOUD_PROJECTS[cloudName(packaged, env)],
    accounts: accountsSwitch(env),
  };
}
