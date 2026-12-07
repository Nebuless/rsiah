#!/usr/bin/env python3
"""End-to-end HTTP smoke test for a URL shortener (stdlib only)."""
import argparse, json, urllib.error, urllib.parse, urllib.request

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl): return None

def request(opener, url, method='GET', data=None):
    req=urllib.request.Request(url, data=data, method=method, headers={'Content-Type':'application/json'})
    try: return opener.open(req, timeout=10)
    except urllib.error.HTTPError as e: return e

def main():
    p=argparse.ArgumentParser(description=__doc__); p.add_argument('--base-url',required=True); a=p.parse_args()
    base=a.base_url.rstrip('/'); opener=urllib.request.build_opener(NoRedirect); target='https://example.com/smoke-test'
    summary={'ok':False}
    try:
        response=request(opener,base+'/api/shorten','POST',json.dumps({'url':target}).encode())
        if response.code not in (200,201): raise AssertionError(f"POST /api/shorten returned HTTP {response.code}")
        payload=json.loads(response.read()); slug=payload.get('slug') or payload.get('shortCode') or payload.get('code')
        if not isinstance(slug,str) or not slug: raise AssertionError('shorten response missing slug')
        response=request(opener,base+'/'+urllib.parse.quote(slug,safe=''))
        location=response.headers.get('Location')
        if response.code != 302: raise AssertionError(f"GET /{slug} returned HTTP {response.code}, expected 302")
        if location != target: raise AssertionError(f"Location mismatch: expected {target!r}, got {location!r}")
        response=request(opener,base+'/api/links')
        if response.code != 200: raise AssertionError(f"GET /api/links returned HTTP {response.code}")
        links=json.loads(response.read()); links=links.get('links',links) if isinstance(links,dict) else links
        link=next((x for x in links if isinstance(x,dict) and (x.get('slug') or x.get('shortCode') or x.get('code'))==slug),None)
        if link is None: raise AssertionError('created link missing from /api/links')
        clicks=link.get('clicks',link.get('clickCount'))
        if not isinstance(clicks,int) or clicks < 1: raise AssertionError(f'click count did not increment: {clicks!r}')
        summary={'ok':True,'slug':slug,'status':302,'location':location,'clicks':clicks}
    except Exception as e: summary={'ok':False,'error':str(e)}
    print(json.dumps(summary,sort_keys=True)); return 0 if summary['ok'] else 1
if __name__=='__main__': raise SystemExit(main())
