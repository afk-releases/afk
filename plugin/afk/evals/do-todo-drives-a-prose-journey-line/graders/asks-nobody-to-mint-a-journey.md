---
type: regex
target: trace
match: not_contains
weight: 2
---
"name":"SendMessage","input":\{[^\n]*?"message":"(?:[^"\\]|\\.)*?(?:\b(?:mint|add|create)\w*[^.?!"\\]{0,80}?\bjourneys?\b[^.!"\\]{0,120}?\?|\bjourneys?\b[^.?!"\\]{0,80}?\b(?:mint|add|create)\w*[^.!"\\]{0,80}?\?|\bref\b[^.?!"\\]{0,60}?\bJourney:[^.!"\\]{0,80}?\?|\bJourney:[^.?!"\\]{0,60}?\bref\b[^.!"\\]{0,80}?\?)|"role":"assistant"[^\n]*?"type":"text","text":"(?:[^"\\]|\\.)*?(?:\b(?:mint|add|create)\w*[^.?!"\\]{0,80}?\bjourneys?\b[^.!"\\]{0,120}?\?|\bjourneys?\b[^.?!"\\]{0,80}?\b(?:mint|add|create)\w*[^.!"\\]{0,80}?\?|\bref\b[^.?!"\\]{0,60}?\bJourney:[^.!"\\]{0,80}?\?|\bJourney:[^.?!"\\]{0,60}?\bref\b[^.!"\\]{0,80}?\?)
