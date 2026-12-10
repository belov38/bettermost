// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package email

import (
	"bytes"
	"encoding/base64"
	"html"
	"image/png"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	stdmail "net/mail"
	"net/textproto"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/mattermost/rsc/qr"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/platform/shared/mail"
)

func TestCondenseSiteURL(t *testing.T) {
	mainHelper.Parallel(t)

	require.Equal(t, "", condenseSiteURL(""))
	require.Equal(t, "mattermost.com", condenseSiteURL("mattermost.com"))
	require.Equal(t, "mattermost.com", condenseSiteURL("mattermost.com/"))
	require.Equal(t, "chat.mattermost.com", condenseSiteURL("chat.mattermost.com"))
	require.Equal(t, "chat.mattermost.com", condenseSiteURL("chat.mattermost.com/"))
	require.Equal(t, "mattermost.com/subpath", condenseSiteURL("mattermost.com/subpath"))
	require.Equal(t, "mattermost.com/subpath", condenseSiteURL("mattermost.com/subpath/"))
	require.Equal(t, "chat.mattermost.com/subpath", condenseSiteURL("chat.mattermost.com/subpath"))
	require.Equal(t, "chat.mattermost.com/subpath", condenseSiteURL("chat.mattermost.com/subpath/"))

	require.Equal(t, "mattermost.com:8080", condenseSiteURL("http://mattermost.com:8080"))
	require.Equal(t, "mattermost.com:8080", condenseSiteURL("http://mattermost.com:8080/"))
	require.Equal(t, "chat.mattermost.com:8080", condenseSiteURL("http://chat.mattermost.com:8080"))
	require.Equal(t, "chat.mattermost.com:8080", condenseSiteURL("http://chat.mattermost.com:8080/"))
	require.Equal(t, "mattermost.com:8080/subpath", condenseSiteURL("http://mattermost.com:8080/subpath"))
	require.Equal(t, "mattermost.com:8080/subpath", condenseSiteURL("http://mattermost.com:8080/subpath/"))
	require.Equal(t, "chat.mattermost.com:8080/subpath", condenseSiteURL("http://chat.mattermost.com:8080/subpath"))
	require.Equal(t, "chat.mattermost.com:8080/subpath", condenseSiteURL("http://chat.mattermost.com:8080/subpath/"))
}

func TestGetLicenseSkuName(t *testing.T) {
	tests := []struct {
		name             string
		license          *model.License
		expectedSku      string
		expectedPrefixed string
	}{
		{
			name:             "nil license",
			license:          nil,
			expectedSku:      "Bettermost",
			expectedPrefixed: "Bettermost",
		},
		{
			name:             "empty sku name",
			license:          &model.License{SkuName: ""},
			expectedSku:      "Bettermost",
			expectedPrefixed: "Bettermost",
		},
		{
			name:             "Professional",
			license:          &model.License{SkuName: "Professional"},
			expectedSku:      "Professional",
			expectedPrefixed: "Bettermost Professional",
		},
		{
			name:             "Enterprise",
			license:          &model.License{SkuName: "Enterprise"},
			expectedSku:      "Enterprise",
			expectedPrefixed: "Bettermost Enterprise",
		},
		{
			name:             "Enterprise Advanced",
			license:          &model.License{SkuName: "Enterprise Advanced"},
			expectedSku:      "Enterprise Advanced",
			expectedPrefixed: "Bettermost Enterprise Advanced",
		},
		{
			name:             "Entry",
			license:          &model.License{SkuName: "Entry"},
			expectedSku:      "Entry",
			expectedPrefixed: "Bettermost Entry",
		},
		{
			name:             "Mattermost Entry (prefixed by license server)",
			license:          &model.License{SkuName: "Mattermost Entry"},
			expectedSku:      "Entry",
			expectedPrefixed: "Bettermost Entry",
		},
		{
			name:             "E10",
			license:          &model.License{SkuName: "E10"},
			expectedSku:      "E10",
			expectedPrefixed: "Bettermost E10",
		},
		{
			name:             "E20",
			license:          &model.License{SkuName: "E20"},
			expectedSku:      "E20",
			expectedPrefixed: "Bettermost E20",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			es := &Service{
				license: func() *model.License { return tt.license },
			}
			require.Equal(t, tt.expectedSku, es.getLicenseSkuName())
			require.Equal(t, tt.expectedPrefixed, es.getPrefixedLicenseSkuName())
		})
	}
}

func TestSendWelcomeEmailWithEmailDisabled(t *testing.T) {
	mainHelper.Parallel(t)
	cfg := &model.Config{}
	cfg.SetDefaults()
	cfg.EmailSettings.SendEmailNotifications = new(false)
	cfg.EmailSettings.RequireEmailVerification = new(false)

	es := &Service{
		config: func() *model.Config { return cfg },
	}

	err := es.SendWelcomeEmail(model.NewId(), "user@example.com", false, false, "en", "http://localhost:8065", "")
	require.NoError(t, err)
}

func TestSendInviteEmails(t *testing.T) {
	mainHelper.Parallel(t)
	th := Setup(t).InitBasic(t)
	th.ConfigureInbucketMail(t)

	emailTo := strings.ToLower(model.NewId()) + "@example.com"
	err := mail.DeleteMailBox(emailTo)
	require.NoError(t, err, "Failed to delete mailbox")

	newInviteData := func() InviteEmailData {
		return InviteEmailData{
			Team:         th.BasicTeam,
			SenderName:   "test-user",
			SenderUserID: th.BasicUser.Id,
			Invites:      []string{emailTo},
			SiteURL:      "http://testserver",
		}
	}

	retrieveEmail := func(t *testing.T) mail.JSONMessageInbucket {
		t.Helper()
		var resultsMailbox mail.JSONMessageHeaderInbucket
		err2 := mail.RetryInbucket(5, func() error {
			var err error
			resultsMailbox, err = mail.GetMailBox(emailTo)
			return err
		})
		if err2 != nil {
			t.Skipf("No email was received, maybe due load on the server: %v", err2)
		}
		require.Len(t, resultsMailbox, 1)
		require.Contains(t, resultsMailbox[0].To[0], emailTo, "Wrong To: recipient")
		resultsEmail, err := mail.GetMessageFromMailbox(emailTo, resultsMailbox[0].ID)
		require.NoError(t, err, "Could not get message from mailbox")
		return resultsEmail
	}

	verifyMailbox := func(t *testing.T) {
		t.Helper()
		email := retrieveEmail(t)
		require.Contains(t, email.Body.HTML, "http://testserver", "Wrong received message %s", email.Body.Text)
		require.Contains(t, email.Body.HTML, "test-user", "Wrong received message %s", email.Body.Text)
		require.Contains(t, email.Body.Text, "http://testserver", "Wrong received message %s", email.Body.Text)
		require.Contains(t, email.Body.Text, "test-user", "Wrong received message %s", email.Body.Text)
	}

	th.UpdateConfig(t, func(cfg *model.Config) {
		*cfg.ServiceSettings.EnableEmailInvitations = true
		*cfg.EmailSettings.SendEmailNotifications = false
	})
	t.Run("SendInviteEmails", func(t *testing.T) {
		err := mail.DeleteMailBox(emailTo)
		require.NoError(t, err, "Failed to delete mailbox")

		err = th.service.SendInviteEmails(th.Context, newInviteData())
		require.NoError(t, err)

		verifyMailbox(t)
	})

	t.Run("SendInviteEmails can return error when SMTP connection fails", func(t *testing.T) {
		originalPort := *th.service.config().EmailSettings.SMTPPort
		originalTimeout := *th.service.config().EmailSettings.SMTPServerTimeout
		th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.EmailSettings.SMTPPort = "5432"
			*cfg.EmailSettings.SMTPServerTimeout = 4
		})
		defer th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.EmailSettings.SMTPPort = originalPort
			*cfg.EmailSettings.SMTPServerTimeout = originalTimeout
		})

		inviteData := newInviteData()
		inviteData.ErrorWhenNotSent = true
		err := th.service.SendInviteEmails(th.Context, inviteData)
		require.Error(t, err)

		err = th.service.SendInviteEmails(th.Context, newInviteData())
		require.NoError(t, err)
	})

	t.Run("SendGuestInviteEmails", func(t *testing.T) {
		err := mail.DeleteMailBox(emailTo)
		require.NoError(t, err, "Failed to delete mailbox")

		err = th.service.SendGuestInviteEmails(
			th.Context,
			th.BasicTeam,
			[]*model.Channel{th.BasicChannel},
			"test-user",
			th.BasicUser.Id,
			nil,
			[]string{emailTo},
			"http://testserver",
			"hello world",
			false,
			false,
			false,
			false,
		)
		require.NoError(t, err)

		verifyMailbox(t)
	})

	t.Run("SendGuestInviteEmail can return error when SMTP connection fails", func(t *testing.T) {
		originalTimeout := *th.service.config().EmailSettings.SMTPServerTimeout
		originalPort := *th.service.config().EmailSettings.SMTPPort
		th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.EmailSettings.SMTPPort = "5432"
			*cfg.EmailSettings.SMTPServerTimeout = 4
		})
		defer th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.EmailSettings.SMTPPort = originalPort
			*cfg.EmailSettings.SMTPServerTimeout = originalTimeout
		})

		err := th.service.SendGuestInviteEmails(
			th.Context,
			th.BasicTeam,
			[]*model.Channel{th.BasicChannel},
			"test-user",
			th.BasicUser.Id,
			nil,
			[]string{emailTo},
			"http://testserver",
			"hello world",
			false,
			false,
			false,
			false,
		)
		require.NoError(t, err)

		err = th.service.SendGuestInviteEmails(
			th.Context,
			th.BasicTeam,
			[]*model.Channel{th.BasicChannel},
			"test-user",
			th.BasicUser.Id,
			nil,
			[]string{emailTo},
			"http://testserver",
			"hello world",
			true,
			false,
			false,
			false,
		)
		require.Error(t, err)
	})

	t.Run("SendGuestInviteEmails should sanitize HTML input", func(t *testing.T) {
		err := mail.DeleteMailBox(emailTo)
		require.NoError(t, err, "Failed to delete mailbox")

		message := `<a href="http://testserver">sanitized message</a>`
		err = th.service.SendGuestInviteEmails(
			th.Context,
			th.BasicTeam,
			[]*model.Channel{th.BasicChannel},
			"test-user",
			th.BasicUser.Id,
			nil,
			[]string{emailTo},
			"http://testserver",
			message,
			false,
			false,
			false,
			false,
		)
		require.NoError(t, err)

		email := retrieveEmail(t)
		require.NotContains(t, email.Body.HTML, message)
		require.Contains(t, email.Body.HTML, "sanitized message")
		require.Contains(t, email.Body.Text, "sanitized message")
	})

	t.Run("SendInviteEmails should contain button URL with 'started by role' param for system user", func(t *testing.T) {
		err := mail.DeleteMailBox(emailTo)
		require.NoError(t, err, "Failed to delete mailbox")

		err = th.service.SendInviteEmails(th.Context, newInviteData())
		require.NoError(t, err)

		email := retrieveEmail(t)
		require.Contains(t, email.Body.HTML, "&amp;sbr=su")
	})

	t.Run("SendInviteEmails should contain button URL with 'started by role' param for system admin", func(t *testing.T) {
		err := mail.DeleteMailBox(emailTo)
		require.NoError(t, err, "Failed to delete mailbox")

		inviteData := newInviteData()
		inviteData.IsSystemAdmin = true
		err = th.service.SendInviteEmails(th.Context, inviteData)
		require.NoError(t, err)

		email := retrieveEmail(t)
		require.Contains(t, email.Body.HTML, "&amp;sbr=sa")
	})

	t.Run("SendInviteEmails should contain button URL with 'started by role' param for first system admin", func(t *testing.T) {
		err := mail.DeleteMailBox(emailTo)
		require.NoError(t, err, "Failed to delete mailbox")

		inviteData := newInviteData()
		inviteData.IsSystemAdmin = true
		inviteData.IsFirstAdmin = true
		err = th.service.SendInviteEmails(th.Context, inviteData)
		require.NoError(t, err)

		email := retrieveEmail(t)
		require.Contains(t, email.Body.HTML, "&amp;sbr=fa")
	})

	t.Run("SendInviteEmails with profiles should put profile fields into token extra and link data", func(t *testing.T) {
		err := mail.DeleteMailBox(emailTo)
		require.NoError(t, err, "Failed to delete mailbox")

		profiles := map[string]*model.MemberInviteProfile{
			emailTo: {
				Email:     emailTo,
				Username:  "dave.roberts",
				FirstName: "Dave",
				LastName:  "Roberts",
			},
		}

		inviteData := newInviteData()
		inviteData.Profiles = profiles
		err = th.service.SendInviteEmails(th.Context, inviteData)
		require.NoError(t, err)

		email := retrieveEmail(t)
		token := findTokenFromEmail(t, th, email.Body.HTML)
		tokenData := model.MapFromJSON(strings.NewReader(token.Extra))
		require.Equal(t, emailTo, tokenData["email"])
		require.Equal(t, "dave.roberts", tokenData["username"])
		require.Equal(t, "Dave", tokenData["first_name"])
		require.Equal(t, "Roberts", tokenData["last_name"])

		linkData := findLinkDataFromEmail(t, email.Body.HTML)
		require.Equal(t, "dave.roberts", linkData["username"])
		require.Equal(t, "Dave", linkData["first_name"])
		require.Equal(t, "Roberts", linkData["last_name"])
	})
}

// findSignupQueryFromEmail extracts the signup_user_complete query parameters from an invite email body.
func findSignupQueryFromEmail(t *testing.T, emailHTML string) url.Values {
	t.Helper()
	re := regexp.MustCompile(`signup_user_complete/\?([^"]*)`)
	matches := re.FindStringSubmatch(html.UnescapeString(emailHTML))
	require.Len(t, matches, 2, "invite email should contain a signup link")
	queryString, err := url.ParseQuery(matches[1])
	require.NoError(t, err)
	return queryString
}

// findTokenFromEmail loads the invitation token referenced by an invite email body.
func findTokenFromEmail(t *testing.T, th *TestHelper, emailHTML string) *model.Token {
	t.Helper()
	queryString := findSignupQueryFromEmail(t, emailHTML)
	token, err := th.service.store.Token().GetByToken(queryString.Get("t"))
	require.NoError(t, err)
	return token
}

// findLinkDataFromEmail parses the d prefill param of the signup link in an invite email body.
func findLinkDataFromEmail(t *testing.T, emailHTML string) map[string]string {
	t.Helper()
	queryString := findSignupQueryFromEmail(t, emailHTML)
	return model.MapFromJSON(strings.NewReader(queryString.Get("d")))
}

func TestSendCloudWelcomeEmail(t *testing.T) {
	mainHelper.Parallel(t)
	th := Setup(t).InitBasic(t)
	th.ConfigureInbucketMail(t)

	emailTo := "testclouduser@example.com"

	t.Run("TestSendCloudWelcomeEmail", func(t *testing.T) {
		verifyMailbox := func(t *testing.T) {
			t.Helper()

			var resultsMailbox mail.JSONMessageHeaderInbucket
			err2 := mail.RetryInbucket(5, func() error {
				var err error
				resultsMailbox, err = mail.GetMailBox(emailTo)
				return err
			})
			if err2 != nil {
				t.Skipf("No email was received, maybe due load on the server: %v", err2)
			}

			require.Len(t, resultsMailbox, 1)
			require.Contains(t, resultsMailbox[0].To[0], emailTo, "Wrong To: recipient")
			resultsEmail, err := mail.GetMessageFromMailbox(emailTo, resultsMailbox[0].ID)
			require.NoError(t, err, "Could not get message from mailbox")
			require.Contains(t, resultsEmail.Subject, "Congratulations!", "Wrong subject message %s", resultsEmail.Subject)
			require.Contains(t, resultsEmail.Body.Text, "Your workspace is ready to go!", "Wrong body %s", resultsEmail.Body.Text)
		}

		err := mail.DeleteMailBox(emailTo)
		require.NoError(t, err, "Failed to delete mailbox")

		err = th.service.SendCloudWelcomeEmail(emailTo, th.BasicUser.Locale, "inviteID", "SomeName", "example.com", "https://example.com")
		require.NoError(t, err)

		verifyMailbox(t)
	})
}

type capturedSMTPMessage struct {
	From string
	To   []string
	Raw  []byte
}

func startTestSMTPServer(t *testing.T, rejectData bool) (string, string, <-chan capturedSMTPMessage) {
	t.Helper()

	l, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { l.Close() })

	messages := make(chan capturedSMTPMessage, 4)
	go func() {
		for {
			conn, acceptErr := l.Accept()
			if acceptErr != nil {
				return
			}
			go func() {
				defer conn.Close()
				c := textproto.NewConn(conn)
				_ = c.PrintfLine("220 localhost ESMTP")

				var msg capturedSMTPMessage
				for {
					line, readErr := c.ReadLine()
					if readErr != nil {
						return
					}
					upper := strings.ToUpper(line)
					switch {
					case strings.HasPrefix(upper, "EHLO"), strings.HasPrefix(upper, "HELO"):
						_ = c.PrintfLine("250 localhost")
					case strings.HasPrefix(upper, "MAIL FROM:"):
						msg.From = strings.TrimSpace(line[len("MAIL FROM:"):])
						_ = c.PrintfLine("250 OK")
					case strings.HasPrefix(upper, "RCPT TO:"):
						msg.To = append(msg.To, strings.TrimSpace(line[len("RCPT TO:"):]))
						_ = c.PrintfLine("250 OK")
					case upper == "DATA":
						if rejectData {
							_ = c.PrintfLine("554 Transaction failed")
							continue
						}
						_ = c.PrintfLine("354 End data with <CR><LF>.<CR><LF>")
						raw, dotErr := c.ReadDotBytes()
						if dotErr != nil {
							return
						}
						msg.Raw = raw
						_ = c.PrintfLine("250 OK")
						messages <- msg
						msg = capturedSMTPMessage{}
					case strings.HasPrefix(upper, "QUIT"):
						_ = c.PrintfLine("221 Bye")
						return
					default:
						_ = c.PrintfLine("250 OK")
					}
				}
			}()
		}
	}()

	host, port, err := net.SplitHostPort(l.Addr().String())
	require.NoError(t, err)
	return host, port, messages
}

func extractEmailPartsWithAttachments(t *testing.T, raw []byte) (subject, to, textBody, htmlBody string, attachments map[string][]byte) {
	t.Helper()

	msg, err := stdmail.ReadMessage(bytes.NewReader(raw))
	require.NoError(t, err)

	subject, err = (&mime.WordDecoder{}).DecodeHeader(msg.Header.Get("Subject"))
	require.NoError(t, err)
	to = msg.Header.Get("To")
	attachments = make(map[string][]byte)

	var walkPart func(header textproto.MIMEHeader, body io.Reader)
	walkPart = func(header textproto.MIMEHeader, body io.Reader) {
		mediaType, params, mtErr := mime.ParseMediaType(header.Get("Content-Type"))
		require.NoError(t, mtErr)

		if strings.HasPrefix(mediaType, "multipart/") {
			mr := multipart.NewReader(body, params["boundary"])
			for {
				part, partErr := mr.NextPart()
				if partErr == io.EOF {
					return
				}
				require.NoError(t, partErr)
				walkPart(part.Header, part)
				part.Close()
			}
		}

		reader := body
		switch strings.ToLower(header.Get("Content-Transfer-Encoding")) {
		case "quoted-printable":
			reader = quotedprintable.NewReader(body)
		case "base64":
			reader = base64.NewDecoder(base64.StdEncoding, body)
		}
		data, readErr := io.ReadAll(reader)
		require.NoError(t, readErr)

		if cid := strings.Trim(header.Get("Content-ID"), "<>"); cid != "" {
			attachments[cid] = data
		} else if name := params["name"]; name != "" {
			attachments[name] = data
		}

		switch mediaType {
		case "text/plain":
			textBody = string(data)
		case "text/html":
			htmlBody = string(data)
		}
	}

	walkPart(textproto.MIMEHeader(msg.Header), msg.Body)
	return subject, to, textBody, htmlBody, attachments
}

func extractEmailParts(t *testing.T, raw []byte) (subject, to, textBody, htmlBody string) {
	t.Helper()
	subject, to, textBody, htmlBody, _ = extractEmailPartsWithAttachments(t, raw)
	return subject, to, textBody, htmlBody
}

func TestInviteEmailsIncludeInlineQR(t *testing.T) {
	mainHelper.Parallel(t)

	t.Run("SendInviteEmails embeds distinct recipient-specific invite-qr.png matching each ButtonURL", func(t *testing.T) {
		th := Setup(t).InitBasic(t)
		smtpHost, smtpPort, delivered := startTestSMTPServer(t, false)
		th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.ServiceSettings.EnableEmailInvitations = true
			*cfg.EmailSettings.SMTPServer = smtpHost
			*cfg.EmailSettings.SMTPPort = smtpPort
		})

		emailOne := "inviteqr1-" + model.NewId() + "@example.com"
		emailTwo := "inviteqr2-" + model.NewId() + "@example.com"
		err := th.service.SendInviteEmails(th.Context, InviteEmailData{
			Team:         th.BasicTeam,
			SenderName:   "Alice",
			SenderUserID: th.BasicUser.Id,
			Invites:      []string{emailOne, emailTwo},
			SiteURL:      "https://chat.example.com",
		})
		require.NoError(t, err)

		buttonURLRe := regexp.MustCompile(`href="(https://chat\.example\.com/signup_user_complete/\?[^"]+)"`)
		seen := make(map[string][]byte, 2)
		for range 2 {
			var msg capturedSMTPMessage
			select {
			case msg = <-delivered:
			case <-time.After(5 * time.Second):
				require.FailNow(t, "expected invite email to be delivered")
			}

			subject, to, _, htmlBody, attachments := extractEmailPartsWithAttachments(t, msg.Raw)
			require.Contains(t, htmlBody, `src="cid:invite-qr.png"`)
			require.Contains(t, htmlBody, "Scan with your phone to join")
			require.NotContains(t, subject+htmlBody, "Mattermost")

			matches := buttonURLRe.FindStringSubmatch(htmlBody)
			require.Len(t, matches, 2, "expected signup ButtonURL in email HTML")
			buttonURL := html.UnescapeString(matches[1])

			qrBytes, ok := attachments["invite-qr.png"]
			require.True(t, ok, "expected invite-qr.png inline attachment")
			_, err = png.Decode(bytes.NewReader(qrBytes))
			require.NoError(t, err)

			expectedQR, err := qr.Encode(buttonURL, qr.M)
			require.NoError(t, err)
			require.Equal(t, expectedQR.PNG(), qrBytes, "invite-qr.png must encode that recipient's exact ButtonURL")

			switch {
			case strings.Contains(to, emailOne):
				seen[emailOne] = qrBytes
			case strings.Contains(to, emailTwo):
				seen[emailTwo] = qrBytes
			default:
				require.FailNowf(t, "unexpected recipient", "got %q", to)
			}
		}

		require.Len(t, seen, 2)
		require.NotEqual(t, seen[emailOne], seen[emailTwo], "distinct recipients must receive distinct invite QR images")
	})

	t.Run("SendInviteEmailsToTeamAndChannels embeds invite-qr.png alongside sender avatar", func(t *testing.T) {
		th := Setup(t).InitBasic(t)
		smtpHost, smtpPort, delivered := startTestSMTPServer(t, false)
		th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.ServiceSettings.EnableEmailInvitations = true
			*cfg.EmailSettings.SMTPServer = smtpHost
			*cfg.EmailSettings.SMTPPort = smtpPort
		})

		emailTo := "invitechanqr" + model.NewId() + "@example.com"
		errs, err := th.service.SendInviteEmailsToTeamAndChannels(th.Context, InviteEmailData{
			Team:               th.BasicTeam,
			Channels:           []*model.Channel{th.BasicChannel},
			SenderName:         "Alice",
			SenderUserID:       th.BasicUser.Id,
			SenderProfileImage: []byte("fake-avatar-bytes"),
			Invites:            []string{emailTo},
			SiteURL:            "https://chat.example.com",
			Message:            "Welcome aboard!",
		})
		require.NoError(t, err)
		require.Empty(t, errs)

		var msg capturedSMTPMessage
		select {
		case msg = <-delivered:
		case <-time.After(5 * time.Second):
			require.FailNow(t, "expected team+channel invite email to be delivered")
		}

		subject, _, _, htmlBody, attachments := extractEmailPartsWithAttachments(t, msg.Raw)
		require.Contains(t, htmlBody, `src="cid:invite-qr.png"`)
		require.Contains(t, htmlBody, `src="cid:user-avatar.png"`)
		require.Contains(t, htmlBody, "Scan with your phone to join")
		require.NotContains(t, subject+htmlBody, "Mattermost")

		qrBytes, ok := attachments["invite-qr.png"]
		require.True(t, ok, "expected invite-qr.png inline attachment")
		_, err = png.Decode(bytes.NewReader(qrBytes))
		require.NoError(t, err)
		require.Contains(t, attachments, "user-avatar.png")
	})

	t.Run("SendGuestInviteEmails does not render invite QR block when ShowInviteQR is unset", func(t *testing.T) {
		th := Setup(t).InitBasic(t)
		smtpHost, smtpPort, delivered := startTestSMTPServer(t, false)
		th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.ServiceSettings.EnableEmailInvitations = true
			*cfg.EmailSettings.SMTPServer = smtpHost
			*cfg.EmailSettings.SMTPPort = smtpPort
		})

		emailTo := "guestqr" + model.NewId() + "@example.com"
		err := th.service.SendGuestInviteEmails(
			th.Context,
			th.BasicTeam,
			[]*model.Channel{th.BasicChannel},
			"Alice",
			th.BasicUser.Id,
			nil,
			[]string{emailTo},
			"https://chat.example.com",
			"",
			false,
			false,
			false,
			false,
		)
		require.NoError(t, err)

		var msg capturedSMTPMessage
		select {
		case msg = <-delivered:
		case <-time.After(5 * time.Second):
			require.FailNow(t, "expected guest invite email to be delivered")
		}

		_, _, _, htmlBody, attachments := extractEmailPartsWithAttachments(t, msg.Raw)
		require.NotContains(t, htmlBody, "cid:invite-qr.png")
		require.NotContains(t, attachments, "invite-qr.png")
	})

	t.Run("skips invite QR attachment when SiteURL is empty or contains userinfo credentials", func(t *testing.T) {
		for _, tc := range []struct {
			name    string
			siteURL string
		}{
			{name: "empty SiteURL", siteURL: ""},
			{name: "credential-bearing SiteURL", siteURL: "https://user:secret@chat.example.com"},
			{name: "empty userinfo SiteURL", siteURL: "https://@chat.example.com"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				th := Setup(t).InitBasic(t)
				smtpHost, smtpPort, delivered := startTestSMTPServer(t, false)
				th.UpdateConfig(t, func(cfg *model.Config) {
					*cfg.ServiceSettings.EnableEmailInvitations = true
					*cfg.EmailSettings.SMTPServer = smtpHost
					*cfg.EmailSettings.SMTPPort = smtpPort
				})

				emailOne := "skipqr1-" + model.NewId() + "@example.com"
				err := th.service.SendInviteEmails(th.Context, InviteEmailData{
					Team:         th.BasicTeam,
					SenderName:   "Alice",
					SenderUserID: th.BasicUser.Id,
					Invites:      []string{emailOne},
					SiteURL:      tc.siteURL,
				})
				require.NoError(t, err)

				select {
				case msg := <-delivered:
					_, _, _, htmlBody, attachments := extractEmailPartsWithAttachments(t, msg.Raw)
					require.NotContains(t, htmlBody, "cid:invite-qr.png")
					require.NotContains(t, attachments, "invite-qr.png")
				case <-time.After(5 * time.Second):
					require.FailNow(t, "expected SendInviteEmails message to be delivered")
				}

				emailTwo := "skipqr2-" + model.NewId() + "@example.com"
				errs, err := th.service.SendInviteEmailsToTeamAndChannels(th.Context, InviteEmailData{
					Team:         th.BasicTeam,
					Channels:     []*model.Channel{th.BasicChannel},
					SenderName:   "Alice",
					SenderUserID: th.BasicUser.Id,
					Invites:      []string{emailTwo},
					SiteURL:      tc.siteURL,
				})
				require.NoError(t, err)
				require.Empty(t, errs)

				select {
				case msg := <-delivered:
					_, _, _, htmlBody, attachments := extractEmailPartsWithAttachments(t, msg.Raw)
					require.NotContains(t, htmlBody, "cid:invite-qr.png")
					require.NotContains(t, attachments, "invite-qr.png")
				case <-time.After(5 * time.Second):
					require.FailNow(t, "expected SendInviteEmailsToTeamAndChannels message to be delivered")
				}
			})
		}
	})
}

func TestSendMobileQRLoginEmail(t *testing.T) {
	mainHelper.Parallel(t)

	t.Run("delivers email with expected subject and body", func(t *testing.T) {
		th := Setup(t).InitBasic(t)
		smtpHost, smtpPort, delivered := startTestSMTPServer(t, false)
		th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.EmailSettings.SMTPServer = smtpHost
			*cfg.EmailSettings.SMTPPort = smtpPort
		})

		emailTo := "mobileqr" + model.NewId() + "@example.com"
		loginTime := time.Date(2026, time.December, 1, 16, 30, 0, 0, time.UTC)

		err := th.service.SendMobileQRLoginEmail(emailTo, th.BasicUser.Locale, "https://example.com", "Android, Android 14", loginTime)
		require.NoError(t, err)

		var msg capturedSMTPMessage
		select {
		case msg = <-delivered:
		case <-time.After(5 * time.Second):
			require.FailNow(t, "expected mobile QR login email to be delivered")
		}

		require.Len(t, msg.To, 1)
		require.Contains(t, msg.To[0], emailTo)

		subject, to, textBody, htmlBody := extractEmailParts(t, msg.Raw)
		require.Contains(t, to, emailTo)
		require.Contains(t, subject, "A mobile device signed in to your account")
		require.Contains(t, textBody, "Android, Android 14")
		require.Contains(t, textBody, "Tue, 01 Dec 2026 16:30:00 UTC")
		require.Contains(t, htmlBody, "Android, Android 14")
		require.Contains(t, htmlBody, "Tue, 01 Dec 2026 16:30:00 UTC")
		require.NotContains(t, subject+textBody+htmlBody, "Mattermost")
	})

	t.Run("returns error when SMTP delivery fails", func(t *testing.T) {
		th := Setup(t).InitBasic(t)
		smtpHost, smtpPort, delivered := startTestSMTPServer(t, true)
		th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.EmailSettings.SMTPServer = smtpHost
			*cfg.EmailSettings.SMTPPort = smtpPort
		})

		emailTo := "mobileqr" + model.NewId() + "@example.com"
		loginTime := time.Date(2026, time.December, 1, 16, 30, 0, 0, time.UTC)

		err := th.service.SendMobileQRLoginEmail(emailTo, th.BasicUser.Locale, "https://example.com", "Android, Android 14", loginTime)
		require.Error(t, err)
		require.Empty(t, delivered)
	})
}

func TestMailServiceConfig(t *testing.T) {
	mainHelper.Parallel(t)
	configuredReplyTo := "feedbackexample@test.com"
	customReplyTo := "customreplyto@test.com"

	emailService := Service{
		config: func() *model.Config {
			return &model.Config{
				ServiceSettings: model.ServiceSettings{
					SiteURL: new(""),
				},
				EmailSettings: model.EmailSettings{
					EnableSignUpWithEmail:             new(bool),
					EnableSignInWithEmail:             new(bool),
					EnableSignInWithUsername:          new(bool),
					SendEmailNotifications:            new(bool),
					UseChannelInEmailNotifications:    new(bool),
					RequireEmailVerification:          new(bool),
					FeedbackName:                      new(string),
					FeedbackEmail:                     new(string),
					ReplyToAddress:                    new(configuredReplyTo),
					FeedbackOrganization:              new(string),
					EnableSMTPAuth:                    new(bool),
					SMTPUsername:                      new(string),
					SMTPPassword:                      new(string),
					SMTPServer:                        new(string),
					SMTPPort:                          new(string),
					SMTPServerTimeout:                 new(int),
					ConnectionSecurity:                new(string),
					SendPushNotifications:             new(bool),
					PushNotificationServer:            new(string),
					PushNotificationContents:          new(string),
					PushNotificationBuffer:            new(int),
					EnableEmailBatching:               new(bool),
					EmailBatchingBufferSize:           new(int),
					EmailBatchingInterval:             new(int),
					EnablePreviewModeBanner:           new(bool),
					SkipServerCertificateVerification: new(bool),
					EmailNotificationContentsType:     new(string),
				},
			}
		},
	}

	t.Run("use custom replyto instead of configured replyto", func(t *testing.T) {
		mailConfig := emailService.mailServiceConfig(customReplyTo)
		require.Equal(t, customReplyTo, mailConfig.ReplyToAddress)
	})

	t.Run("use configured replyto", func(t *testing.T) {
		mailConfig := emailService.mailServiceConfig("")
		require.Equal(t, configuredReplyTo, mailConfig.ReplyToAddress)
	})
}
