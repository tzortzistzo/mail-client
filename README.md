# Mail για Windows

Πρόγραμμα email για Windows με εμφάνιση εμπνευσμένη από το Apple Mail. Λειτουργεί με οποιονδήποτε λογαριασμό IMAP/SMTP και έρχεται έτοιμο για Cosmote (otenet.gr / cosmotemail.gr).

## Εγκατάσταση
Κατέβασε το `Mail-Setup-X.Y.Z.exe` από τα [Releases](https://github.com/tzortzistzo/mail-client/releases/latest) και τρέξε το. Επειδή το αρχείο δεν έχει ψηφιακή υπογραφή, τα Windows SmartScreen ίσως εμφανίσουν προειδοποίηση: πάτα «Περισσότερες πληροφορίες» → «Εκτέλεση ούτως ή άλλως».

## Ρυθμίσεις Cosmote (προσυμπληρωμένες)
| | Διακομιστής | Θύρα | Ασφάλεια |
|---|---|---|---|
| Εισερχόμενα (IMAP) | imap.cosmotemail.gr | 993 | SSL/TLS |
| Εξερχόμενα (SMTP) | mailgate.cosmotemail.gr | 587 | STARTTLS |

Όνομα χρήστη: ολόκληρη η διεύθυνση email. Ο κωδικός αποθηκεύεται κρυπτογραφημένος στον υπολογιστή σου (Windows DPAPI μέσω Electron safeStorage).

## Συντομεύσεις
| Ενέργεια | Πλήκτρα |
|---|---|
| Νέο μήνυμα | Ctrl+N |
| Απάντηση / σε όλους / προώθηση | Ctrl+R / Ctrl+Shift+R / Ctrl+Shift+F |
| Λήψη νέων | Ctrl+Shift+N |
| Διαγραφή | Delete |
| Σημαία / μη αναγνωσμένο | Ctrl+Shift+L / Ctrl+Shift+U |
| Αρχειοθέτηση / ανεπιθύμητο | Ctrl+Shift+A / Ctrl+Shift+J |
| Αναζήτηση | Ctrl+F |
| Αποστολή (στη σύνταξη) | Ctrl+Enter |
| Εκτύπωση | Ctrl+P |
| Μετακίνηση σε φάκελο | Ctrl+Shift+M |
| Αναίρεση (διαγραφή/μετακίνηση) | Ctrl+Z |
| Άνοιγμα σε νέο παράθυρο | Enter ή διπλό κλικ |
| Μεγέθυνση/σμίκρυνση | Ctrl + / Ctrl − / Ctrl 0 |
| Ρυθμίσεις | Ctrl+, |

## Ενημερώσεις
Η εφαρμογή ελέγχει για νέα έκδοση στην εκκίνηση και κάθε 4 ώρες (και χειροκίνητα: Ρυθμίσεις → Ενημερώσεις). Οι εκδόσεις χτίζονται αυτόματα από το GitHub Actions σε κάθε push στο `main` που αλλάζει το `version` του `package.json`.

## Ανάπτυξη
```
npm install
npm start
```
