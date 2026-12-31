/**
 * The bridge's own browser: a Chrome with a profile directory of its own, found through the profile's lock or
 * started. A browser with any other profile is never used. See doc/USAGE.md, "The browser".
 */
import { fetch } from '../../lib/fetch.js';
import { CDP } from './cdp.js';
import { exec, readlink, setTimeout, stat, open as openFd, close, O_WRONLY } from 'os';
import { getenv, loadFile, open as fopen } from 'std';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const HOSTS = ['127.0.0.1', '[::1]']; /* two browsers can hold one port, one on each */
const NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];

/* the pid of the browser holding `profile`, null if none does: its SingletonLock links to "host-pid" */
export function profilePid(profile) {
  const [link, err] = readlink(`${profile}/SingletonLock`);
  const pid = err ? 0 : +link.slice(link.lastIndexOf('-') + 1);
  return pid && commandLine(pid) !== null ? pid : null;
}

function commandLine(pid) {
  /* not loadFile(): it gives '' for a file of size 0, as all of /proc are */
  const f = fopen(`/proc/${pid}/cmdline`, 'r');
  if(!f) return null;
  const s = f.readAsString();
  f.close();
  return s.replace(/\0/g, ' ');
}

const isHeadless = pid => /(^| )--headless\b/.test(commandLine(pid) ?? '');

/* the added arguments of a start: headless true or false overrides what `args` say, undefined leaves them */
export function browserArgs(args, headless) {
  if(headless === undefined) return args;
  const rest = args.filter(a => !/^--headless(=|$)/.test(a));
  return headless ? [...rest, '--headless=new'] : rest;
}

/* what answers on host:port as a browser, or null */
async function version(host, port) {
  try {
    return await (await fetch(`http://${host}:${port}/json/version`)).json();
  } catch(e) {
    return null;
  }
}

function executable() {
  const set = getenv('CHAT_BRIDGE_BROWSER');
  if(set) return set;
  for(const dir of (getenv('PATH') ?? '').split(':'))
    for(const name of NAMES) if(!stat(`${dir}/${name}`)[1]) return `${dir}/${name}`;
  return null;
}

/* the address under which process `pid` answers: { host, port, version }, or null */
async function reach(pid, port, isPid) {
  for(const host of HOSTS) {
    const v = await version(host, port);
    if(v && (await isPid(`ws://${host}:${port}${v.webSocketDebuggerUrl.replace(/^ws:\/\/[^\/]+/, '')}`, pid))) return { host, port, version: v.Browser };
  }
  return null;
}

/* { host, port, pid, version, profile, launched } of the profile's browser, started from port `first` upwards if it
   is not running. isPid(webSocketUrl, pid) tells whether the browser there is that process. Throws why not */
export async function ownBrowser({ profile, first, isPid, headless }) {
  let pid = profilePid(profile);
  if(pid) {
    const flag = /--remote-debugging-port=(\d+)/.exec(commandLine(pid))?.[1];
    const port = +flag || +(loadFile(`${profile}/DevToolsActivePort`) ?? '').split('\n')[0];
    const at = port && (await reach(pid, port, isPid));
    if(at) return { ...at, pid, profile, headless: isHeadless(pid), launched: false };
    throw new Error(`the profile ${profile} is open in a browser (pid ${pid}) without a usable debugging port${port ? ` (${port})` : ''}; close that browser`);
  }

  const exe = executable();
  if(!exe) throw new Error(`no browser to start (none of ${NAMES.join(', ')} in PATH; CHAT_BRIDGE_BROWSER names one)`);

  let port = first;
  while((await version(HOSTS[0], port)) || (await version(HOSTS[1], port))) if(++port >= first + 20) throw new Error(`no free port from ${first} to ${port - 1}`);

  const extra = browserArgs((getenv('CHAT_BRIDGE_BROWSER_ARGS') ?? '').split(' ').filter(Boolean), headless);
  const null_ = openFd('/dev/null', O_WRONLY);
  /* a session of its own: it outlives the bridge and keeps its logins and tabs */
  exec(['setsid', exe, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', ...extra, 'about:blank'], { block: false, stdout: null_, stderr: null_ });
  close(null_);

  for(const end = Date.now() + 20000; Date.now() < end; await sleep(300)) {
    pid = profilePid(profile);
    const at = pid && (await reach(pid, port, isPid));
    if(at) return { ...at, pid, profile, headless: isHeadless(pid), launched: true };
  }
  throw new Error(`${exe} did not come up on port ${port} with the profile ${profile}`);
}

/* a new tab on the home of `site` that no request of a server was given: { chat, close() }. It opens in the browser
   the site `key` is in (the image commands are gemini's). `bridge` gives that browser and attaches to the tab */
export async function openTab(bridge, site, key = 'gemini', connect = () => new CDP()) {
  const at = bridge.browser(key);
  const version = await at.json('/json/version');
  const browser = connect();
  await browser.open(at.ws(version.webSocketDebuggerUrl));
  const { targetId } = await browser.send('Target.createTarget', { url: site.home, newWindow: false, background: true });
  const chat = await bridge.attach((await at.tabs()).find(t => t.id == targetId), site);
  chat.targetId = targetId;
  return {
    chat,
    async close() {
      await browser.send('Target.closeTarget', { targetId });
      chat.cdp.close();
      browser.close();
    },
  };
}
