# Word lists

Both lists are lowercase, one entry per line, letters and digits only (the same `normalise` rule as `src/captions.ts`).

## common-en.txt

Common English words (SCOWL sizes 10 to 35, English and American spellings), about 340 KB. Source: SCOWL from the npm package `wordlist-english@1.2.1`; the licence is in `SCOWL-LICENSE.txt`. Caption name fixes never touch these words.

## names-en.txt

About 7,350 common US surnames and given names, about 52 KB. The automatic caption name fixes use it to tell a real name ("Johnson") from a misheard word ("Genson"): a known name needs a closer spelling match before it is rewritten.

Sources, both works of the US federal government and in the public domain:

- Surnames: US Census Bureau, 2010 surnames file, `https://www2.census.gov/topics/genealogy/2010surnames/names.zip` (the 5,000 most frequent by rank).
- Given names: US Social Security Administration, national baby names, `https://www.ssa.gov/oact/babynames/names.zip` (the 3,000 with the highest total count over the birth years 1970 to 2025, boys and girls together).

Built on 2026-12-06. `www.ssa.gov` answered HTTP 403 (Akamai "Access Denied") to the machine that built this list, so the SSA file was fetched from the Internet Archive's unmodified copy of the same URL, snapshot 20261127055533: `https://web.archive.org/web/20261127055533id_/https://www.ssa.gov/oact/babynames/names.zip`. When you rebuild, prefer the official URL.

To rebuild (names under 3 letters are dropped, the rest normalised, de-duplicated and sorted):

```sh
mkdir -p /tmp/names/census /tmp/names/ssa
curl -fL -o /tmp/names/census/names.zip https://www2.census.gov/topics/genealogy/2010surnames/names.zip
curl -fL -o /tmp/names/ssa/names.zip https://www.ssa.gov/oact/babynames/names.zip
(cd /tmp/names/census && unzip -o names.zip) && (cd /tmp/names/ssa && unzip -o names.zip)
node assets/words/build-names.mjs /tmp/names/census /tmp/names/ssa
```
