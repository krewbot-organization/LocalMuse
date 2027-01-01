// Which subjects say that a password or a way back into an account was changed: what has happened, never an offer or advice.
import { expect, test } from "bun:test";
import { changedBySubject } from "../../src/checkin/notice-words.ts";

test("a changed password or recovery setting, in the main languages", () => {
  const password = [
    "Your password was changed",
    "Your Example password has been reset",
    "Password changed",
    "You successfully changed your password",
    "Ihr Passwort wurde geändert",
    "Votre mot de passe a été modifié",
    "Tu contraseña ha sido cambiada",
    "Se cambió la contraseña de tu cuenta",
    "La password è stata modificata",
    "Sua senha foi alterada",
    "Je wachtwoord is gewijzigd",
    "Hasło do Twojego konta zostało zmienione",
    "Ditt lösenord har ändrats",
    "Şifreniz değiştirildi",
    "Ваш пароль был изменён",
    "パスワードが変更されました",
    "您的密码已更改",
    "비밀번호가 변경되었습니다",
  ];
  expect(password.filter((s) => changedBySubject(s) !== "password")).toEqual([]);
  const recovery = [
    "Your recovery email was changed",
    "Two-step verification turned off",
    "A recovery phone was added to your account",
    "Zwei-Faktor-Authentifizierung wurde deaktiviert",
    "Votre adresse de récupération a été modifiée",
    "Verificación en dos pasos desactivada",
    "再設定用のメールアドレスが変更されました",
  ];
  expect(recovery.filter((s) => changedBySubject(s) !== "recovery")).toEqual([]);
});

test("not advice, an offer, a request, a newsletter or an answer", () => {
  const others = [
    "Your January security newsletter",
    "5 tips for a safer account",
    "How to change your password",
    "How your password was changed by hackers: our guide",
    "Change your password now",
    "Reset your password",
    "Password reset request",
    "Time to update your recovery email",
    "Our password rules have been updated",
    "Was your password changed?",
    "Re: Your password was changed",
    "Passwort ändern",
    "Setze dein Passwort zurück",
    "Réinitialisez votre mot de passe",
    "Restablece tu contraseña",
    "Turn on two-step verification",
    "Your order was updated",
    "パスワードを変更してください",
  ];
  expect(others.filter((s) => changedBySubject(s))).toEqual([]);
});
