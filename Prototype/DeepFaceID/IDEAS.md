# Možná budoucí rozšíření a úpravy implementace

1. Omezit horní hranici úhlu rotace hlavy, například nad 45 stupňů, a uvažovat Deepfake Score pouze v určitém rozsahu, například 35 až 45 stupňů.

2. Omezit zhora počet zakrytých bodů obličeje, případně zakrytou plochu obličeje.
   - Případně nastavit striktnější confidence rate pro rozpoznání obličeje v souboru `landmark_extractor.py`, například z 0.5 na 0.8.

3. Vypnout nebo neuvažovat Deepfake Score v případech, kdy je rychlost rotace hlavy nebo pohybu ruky příliš vysoká. Často pak dochází k rozmazání obličeje a zkreslení Deepfake Score.

4. Odkomentovat akce Gaze Left / Right / Up / Down.

5. Akce vybírat opravdu náhodně, pouze bez opakování.

6. Odstranit Temporal Detector a vyhodnocovat výsledky pouze vůči detektoru UCF.

7. Upravit kalibraci. Hrozí zkreslení výstupů až „přetrénování“ na DeepFaceLive datech.
   - Logistic Regression / Random Forest
