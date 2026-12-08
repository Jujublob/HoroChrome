#!/usr/bin/env python3
# Horde CLI : discute avec une API compatible OpenAI (AI Horde par défaut) depuis le terminal.
# Aucune dépendance : Python standard uniquement. Prévu pour Termux (Chromebook) et Linux.
#
# Installation :  pkg install python   puis   python termux/horde-cli.py
# Personnalisation par variables d'environnement :
#   HORDE_API_URL  (défaut : AI Horde)   HORDE_KEY (défaut : anonyme)
#   HORDE_MODEL    (défaut : modèle IA Horde gratuit)
# Commandes : /nouvelle  (efface l'historique)   /quit  (sort)

import json
import os
import sys
import urllib.error
import urllib.request

API_URL = os.environ.get('HORDE_API_URL', 'https://oai.aihorde.net/v1/chat/completions').rstrip('/')
API_KEY = os.environ.get('HORDE_KEY', '0000000000')
MODEL = os.environ.get('HORDE_MODEL', 'koboldcpp/G4-MeroMero-26B-A4B-it-uncensored-heretic')
HISTORY_FILE = os.path.expanduser('~/.horde_cli_history.json')
MAX_HISTORY = 12
MAX_TOKENS = 700

SYSTEM_PROMPT = (
    "Tu es Horde, un assistant en ligne de commande francophone. "
    "Réponds de façon directe et concise, en français."
)


def load_history():
    try:
        with open(HISTORY_FILE, encoding='utf-8') as f:
            data = json.load(f)
        if isinstance(data, list):
            return data
    except (OSError, ValueError):
        pass
    return []


def save_history(history):
    try:
        os.makedirs(os.path.dirname(HISTORY_FILE), exist_ok=True)
        with open(HISTORY_FILE, 'w', encoding='utf-8') as f:
            json.dump(history, f, ensure_ascii=False)
    except OSError as e:
        print(f'[horde-cli] historique non sauvegardé : {e}')


def call_api(messages):
    body = json.dumps({
        'model': MODEL,
        'messages': messages,
        'temperature': 0.2,
        'max_tokens': MAX_TOKENS
    }).encode('utf-8')
    req = urllib.request.Request(API_URL, data=body, headers={
        'Content-Type': 'application/json',
        'Authorization': f'Bearer {API_KEY}'
    })
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            data = json.loads(r.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        detail = e.read().decode('utf-8', 'replace')[:300]
        raise RuntimeError(f'HTTP {e.code} : {detail}') from e
    except urllib.error.URLError as e:
        raise RuntimeError(f'réseau indisponible : {e.reason}') from e
    try:
        return data['choices'][0]['message']['content'].strip()
    except (KeyError, IndexError, TypeError) as e:
        raise RuntimeError(f'réponse inattendue de l\'API : {data}') from e


def fit(messages):
    system = {'role': 'system', 'content': SYSTEM_PROMPT}
    return [system] + messages[-MAX_HISTORY:]


def main():
    history = load_history()
    print(f'[horde-cli] {API_URL} | modèle : {MODEL}')
    print('[horde-cli] /nouvelle = repartir de zéro, /quit = sortir')
    while True:
        try:
            line = input('toi> ').strip()
        except (EOFError, KeyboardInterrupt):
            print()
            break
        if not line:
            continue
        if line in ('/quit', '/exit', '/q'):
            break
        if line in ('/nouvelle', '/new', '/reset'):
            history = []
            save_history(history)
            print('[horde-cli] historique effacé.')
            continue
        history.append({'role': 'user', 'content': line})
        try:
            reply = call_api(fit(history))
        except RuntimeError as e:
            history.pop()
            print(f'[erreur] {e}')
            continue
        history.append({'role': 'assistant', 'content': reply})
        save_history(history)
        print(f'horde> {reply}\n')
    save_history(history)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
